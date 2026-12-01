// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {CapPairFixture, RangeEdgeBase} from "test/refute/RefuteRound2Hook.t.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev Amendment 3.5's stated limit, measured: a push held across blocks moves the hook's reference
/// one tick per second, and the cap is measured from the reference. On a hook-referenced pair at the
/// factory's cap the solver holding vault1's signed recentre (which sells token0) pushes spot down to
/// the top of tick r - hold, waits `hold` seconds, pushes to one wei above the bottom of tick
/// r - hold - cap (the farthest the vault admits), settles at the reference (now r - hold) and pushes
/// spot back to the honest price. The pusher also pays the fill. Everything is valued at the honest
/// price; the control is the same settlement at the honest price with no push.
///
/// No arbitrage against the held push is modelled: nobody trades the pushed price back during the
/// hold, so the pusher pays only the fees and rounding of its own two legs.
///
/// Each test asserts only what it measured: which holds settle and which are refused (and by what),
/// the sign of vault1's and the pusher's change, that the pusher gains at most what vault1 loses,
/// and that vault1's change net of the control is no worse than hold + 1 ticks (1 bp each) of the
/// value it sells: the reference follows the push one tick per second, and the reference is the
/// floor of its tick.
abstract contract HeldPushMeasure is CapPairFixture {
    struct Row {
        bool ok;
        bytes4 reason;
        int256 vault;
        int256 pusher;
        int256 sold;
    }

    uint160 internal honestSqrtR3;
    int24 internal refR3;

    /// @dev vault1's signed recentre; `feeBand` signs a price band of one fee width around the
    /// honest price instead of the cap fixtures' +-1%.
    function _recentre(bool feeBand) internal view virtual returns (VennorTypes.Intent memory a);

    function _band(VennorTypes.Intent memory a, bool feeBand) internal view {
        uint256 p = FullMath.mulDiv(honestSqrtR3, uint256(honestSqrtR3) * 1e18, uint256(1) << 192);
        (a.minPriceWad, a.maxPriceWad) = feeBand
            ? (p * (1e6 - _fee()) / 1e6, p * (1e6 + _fee()) / 1e6)
            : (p * 99 / 100, p * 101 / 100);
    }

    function _worth(uint256 a0, uint256 a1) internal view returns (int256) {
        return int256(FullMath.mulDiv(a0, uint256(honestSqrtR3) * honestSqrtR3, uint256(1) << 192) + a1);
    }

    function _vault1() internal view returns (int256) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        return _worth(a0, a1);
    }

    function _pusher() internal view returns (int256) {
        return _worth(coin0.balanceOf(address(this)), coin1.balanceOf(address(this)));
    }

    function run(int24 hold, bool feeBand, bool push) external returns (Row memory w) {
        VennorTypes.Intent memory a = _recentre(feeBand);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        int256 v = _vault1();
        int256 me = _pusher();
        w.sold = _worth(a.sellAmount, 0);
        if (push) {
            if (hold > 0) {
                _moveTo(TickMath.getSqrtPriceAtTick(refR3 - hold + 1) - 1);
                _next(uint256(uint24(hold)));
            }
            _moveTo(TickMath.getSqrtPriceAtTick(refR3 - hold - cap) + 1);
        }
        (uint256 refPrice, int24 refTick,) = liquidityHook.read();
        require(refTick == refR3 - hold, "the reference followed the held push");
        uint256 pay = FullMath.mulDivRoundingUp(a.sellAmount, refPrice, 1e18);
        try clearing.executeSingle(a, sig, VennorTypes.SingleFillPlan(pay, 0)) {
            w.ok = true;
        } catch (bytes memory err) {
            if (err.length >= 4) w.reason = bytes4(err);
        }
        if (push) _moveTo(honestSqrtR3);
        w.vault = _vault1() - v;
        w.pusher = _pusher() - me;
    }

    function _measure(int24 hold, bool feeBand, bool push) internal returns (Row memory w) {
        uint256 snap = vm.snapshotState();
        w = this.run(hold, feeBand, push);
        vm.revertToState(snap);
        string memory at = string.concat(
            feeBand ? "  one-fee band, " : "  +-1% band, ", push ? string.concat("hold ", vm.toString(hold), " s") : "control"
        );
        if (w.ok) {
            emit log_named_decimal_int(string.concat(at, ": vault1 change (token1)"), w.vault, 6);
            emit log_named_decimal_int(string.concat(at, ": pusher change (token1)"), w.pusher, 6);
        } else {
            emit log_named_bytes(string.concat(at, ": refused"), abi.encodePacked(w.reason));
            emit log_named_decimal_int(string.concat(at, ": pusher change (token1)"), w.pusher, 6);
        }
    }

    bytes4 internal constant SETTLES = bytes4(0);
    bytes4 internal constant INVENTORY = StrategyVault.InventoryLimitExceeded.selector;
    bytes4 internal constant MIN_OUT = PairClearinghouse.MinimumOutput.selector;
    bytes4 internal constant BAND = PairClearinghouse.PriceOutsideIntent.selector;

    function _sign(int256 x, int8 expected, string memory what) internal pure {
        if (expected < 0) assertLt(x, 0, what);
        else assertGt(x, 0, what);
    }

    /// @dev outcome[band][k] for holds 1, 10, 30 and 60 s: SETTLES or the refusal; for settled rows
    /// the measured signs of vault1's and the pusher's change.
    function _assertTable(
        Row[5][2] memory rows,
        bytes4[4][2] memory outcome,
        int8[4][2] memory vaultSign,
        int8[4][2] memory pusherSign
    ) internal pure {
        int24[4] memory holds = [int24(1), 10, 30, 60];
        for (uint256 b; b < 2; ++b) {
            assertTrue(rows[b][0].ok, "the control settles");
            for (uint256 k; k < 4; ++k) {
                Row memory w = rows[b][k + 1];
                if (outcome[b][k] != SETTLES) {
                    assertFalse(w.ok, "refused");
                    assertEq(w.reason, outcome[b][k], "refused by");
                    assertLt(w.pusher, 0, "a refused push costs the pusher its fees");
                    continue;
                }
                assertTrue(w.ok, "settles");
                _sign(w.vault, vaultSign[b][k], "vault1's change");
                _sign(w.pusher, pusherSign[b][k], "the pusher's change");
                assertLe(w.pusher, -w.vault, "the pusher gains at most what vault1 loses");
                assertGe(
                    w.vault - rows[b][0].vault,
                    -w.sold * (int256(holds[k]) + 1) / 10_000,
                    "vault1 loses at most hold + 1 ticks of the value it sells"
                );
            }
        }
    }

    /// @dev rows[band][k]: k = 0 control, then holds 1, 10, 30 and 60 s.
    function _table() internal returns (Row[5][2] memory rows) {
        int24[4] memory holds = [int24(1), 10, 30, 60];
        emit log_named_uint("fee (pips)", _fee());
        emit log_named_int("cap (ticks)", cap);
        emit log_named_int("reference tick r minus centre", refR3 - center);
        for (uint256 b; b < 2; ++b) {
            rows[b][0] = _measure(0, b == 1, false);
            for (uint256 k; k < 4; ++k) {
                Row memory w = _measure(holds[k], b == 1, true);
                rows[b][k + 1] = w;
                if (w.ok) {
                    emit log_named_decimal_int(
                        "    vault1 change net of the control, bps of the value sold",
                        (w.vault - rows[b][0].vault) * 1e6 / w.sold,
                        2
                    );
                }
            }
        }
    }
}

/// @dev Item 4's worst shape: the downward range edge (honest price at the top of tick r, vault1 out
/// of range and all token0, recentring into [r - cap + 1 - width, r - cap + 1] by selling token0
/// down to 18%) at the widest grid width, where item 4's margin was least.
abstract contract HeldEdgeBase is RangeEdgeBase, HeldPushMeasure {
    function _below() internal pure override returns (bool) {
        return true;
    }

    function _width() internal pure virtual returns (int24);

    function setUp() public virtual override(CapPairFixture, RangeEdgeBase) {
        RangeEdgeBase.setUp();
        (honestSqrtR3, refR3) = (honestSqrt, ref);
    }

    function _recentre(bool feeBand) internal view override returns (VennorTypes.Intent memory a) {
        a = _intent(_width());
        _band(a, feeBand);
    }
}

/// @dev A symmetric recentre: the price has fallen 300 ticks to the floor of tick r = centre - 300,
/// vault1's old range (centre +-600) is still in range, and vault1 moves it to r +-600, selling the
/// token0 above half its value.
abstract contract HeldSymmetricBase is HeldPushMeasure {
    function setUp() public virtual override {
        super.setUp();
        _next(100);
        _moveTo(TickMath.getSqrtPriceAtTick(center - 300));
        _next(1500);
        (honestSqrtR3, refR3) = _spot();
        (, int24 t,) = liquidityHook.read();
        require(t == refR3, "the reference on the honest tick");
        require(vault1.position().lower < refR3 && vault1.position().upper > refR3, "vault1 in range");
    }

    function _recentre(bool feeBand) internal view override returns (VennorTypes.Intent memory a) {
        uint256 p = FullMath.mulDiv(honestSqrtR3, uint256(honestSqrtR3) * 1e18, uint256(1) << 192);
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 v0 = FullMath.mulDiv(a0, p, 1e18);
        uint256 sell0 = FullMath.mulDiv(v0 - (v0 + a1) / 2, 1e18, p);
        a = intent(true, true, sell0, FullMath.mulDiv(sell0, p, 1e18) * 995 / 1000);
        (a.lower, a.upper, a.nonce) = (refR3 - 600, refR3 + 600, 7);
        _band(a, feeBand);
    }
}

contract R3HeldEdgeFee100Test is HeldEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function _width() internal pure override returns (int24) {
        return 120;
    }

    function test_statedLimit_heldPushAgainstTheRangeEdgeRecentreAtFee100() public {
        _assertTable(
            _table(),
            [[SETTLES, SETTLES, INVENTORY, MIN_OUT], [BAND, BAND, BAND, BAND]],
            [[int8(-1), -1, 0, 0], [int8(0), 0, 0, 0]],
            [[int8(1), 1, 0, 0], [int8(0), 0, 0, 0]]
        );
    }
}

contract R3HeldEdgeFee3000Test is HeldEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function _width() internal pure override returns (int24) {
        return 1200;
    }

    function test_statedLimit_heldPushAgainstTheRangeEdgeRecentreAtFee3000() public {
        _assertTable(
            _table(),
            [[SETTLES, SETTLES, SETTLES, MIN_OUT], [SETTLES, SETTLES, BAND, BAND]],
            [[int8(-1), -1, -1, 0], [int8(-1), -1, 0, 0]],
            [[int8(1), 1, 1, 0], [int8(1), 1, 0, 0]]
        );
    }
}

contract R3HeldSymmetricFee100Test is HeldSymmetricBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function test_statedLimit_heldPushAgainstASymmetricRecentreAtFee100() public {
        _assertTable(
            _table(),
            [[SETTLES, SETTLES, SETTLES, MIN_OUT], [SETTLES, BAND, BAND, BAND]],
            [[int8(-1), -1, -1, 0], [int8(-1), 0, 0, 0]],
            [[int8(1), 1, 1, 0], [int8(1), 0, 0, 0]]
        );
    }
}

contract R3HeldSymmetricFee3000Test is HeldSymmetricBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    /// @dev At fee 3000 the 29-tick push and its return pay vault1 fees: a one-second hold leaves
    /// vault1 ahead and the pusher behind, ten seconds costs both.
    function test_statedLimit_heldPushAgainstASymmetricRecentreAtFee3000() public {
        _assertTable(
            _table(),
            [[SETTLES, SETTLES, SETTLES, MIN_OUT], [SETTLES, SETTLES, SETTLES, BAND]],
            [[int8(1), -1, -1, 0], [int8(1), -1, -1, 0]],
            [[int8(-1), -1, 1, 0], [int8(-1), -1, 1, 0]]
        );
    }
}
