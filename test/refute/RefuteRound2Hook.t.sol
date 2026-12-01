// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {FactoryTest} from "test/Factory.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

/// @dev Round 2 refute, the hook lens (spec 2.2, 2.5). Copied from the refuter's worktree
/// (r2-hook, test/refute2/): CapPairFixture, the displacement-cap edge rows, the held push, the
/// factory's acceptance of the fee 0, 99 and 100 pairs, and the seed tests. The 2.1 gas scans
/// (R2GasScan, R2GasShapes, R2GasBuilderScenarios) are not copied.

/// @dev A hook-referenced pair at any fee and tick spacing, with both mandates at the factory's
/// displacement cap (fee / 100 - 1 ticks). vault1's initial range is centre +-600 and vault2's
/// centre +-1,800, so a price between the two upper edges leaves vault1 out of range and vault2
/// in range. Both vaults are active when setUp returns.
abstract contract CapPairFixture is NativeFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    int24 internal cap;
    int24 internal spacing;

    function _fee() internal pure virtual returns (uint24);
    function _spacing() internal pure virtual returns (int24);

    /// @dev The mandates' maxSpotDeviation; the factory's cap for a hook-referenced pair by default.
    function _deviation() internal pure virtual returns (int24) {
        return int24(uint24(_fee() / 100)) - 1;
    }

    function _minWidth() internal pure virtual returns (int24) {
        return 2 * _spacing();
    }

    /// @dev Multiplies both vaults' deposits.
    function _scale() internal pure virtual returns (uint256) {
        return 1;
    }

    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        (m.initialLower, m.initialUpper) = first ? (center - 600, center + 600) : (center - 1800, center + 1800);
    }

    function setUp() public virtual override {
        vm.warp(1_800_000_000);
        core = new PoolManager(address(this));
        clearing = new PairClearinghouse(core, address(this));
        NativeTestToken x = new NativeTestToken();
        NativeTestToken y = new NativeTestToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        coin0.setDecimals(18);
        coin1.setDecimals(6);
        spacing = _spacing();
        cap = _deviation();
        initialSqrtPrice = 3543191142285914205922034; // sqrt(2e9 / 1e18) in Q96
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        center = currentTick / spacing * spacing;
        if (center > currentTick) center -= spacing;
        bytes memory init = abi.encodePacked(type(VennorHook).creationCode, abi.encode(core, address(this)));
        bytes32 salt;
        for (uint256 i;; ++i) {
            salt = bytes32(i);
            address predicted = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(init)))))
            );
            if (uint160(predicted) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS) break;
        }
        liquidityHook = new VennorHook{salt: salt}(core, address(this));
        pool = PoolKey(
            Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), _fee(), spacing, IHooks(address(liquidityHook))
        );
        policy = VennorTypes.Mandate({
            initialLower: center - 1200, initialUpper: center + 1200,
            minWidth: _minWidth(), maxWidth: 3600, maxCenterDeviation: 1200, maxSpotDeviation: cap,
            minRebalanceInterval: 60, oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 10), expiry: uint64(block.timestamp + 7 days),
            maxIdleBps: 2000, minBaseValueBps: 1500, maxBaseValueBps: 8500,
            maxActionCostBps: 100, sessionBudgetQuote: 1000e6, roundingToleranceQuote: 10
        });
        vault1 = new StrategyVault(core, pool, curatorAddress(true), address(clearing), liquidityHook, _mandate(true), address(this));
        vault2 = new StrategyVault(core, pool, curatorAddress(false), address(clearing), liquidityHook, _mandate(false), address(this));
        liquidityHook.registerVault(address(vault1));
        liquidityHook.registerVault(address(vault2));
        liquidityHook.seal();
        clearing.registerPair(address(vault1), address(vault2));
        core.initialize(pool, initialSqrtPrice);
        coin0.mint(address(this), 100_000 ether);
        coin1.mint(address(this), 1_000_000_000e6);
        coin0.approve(address(vault1), type(uint256).max);
        coin1.approve(address(vault1), type(uint256).max);
        coin0.approve(address(vault2), type(uint256).max);
        coin1.approve(address(vault2), type(uint256).max);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vault1.deposit(20 ether * _scale(), 40_000e6 * _scale(), 1 ether, investor1);
        vault2.deposit(20 ether * _scale(), 40_000e6 * _scale(), 1 ether, investor2);
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(vm.getBlockTimestamp() + 61);
    }

    function _next(uint256 secs) internal {
        vm.warp(vm.getBlockTimestamp() + secs);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _spot() internal view returns (uint160 sqrtPrice, int24 tick) {
        (sqrtPrice, tick,,) = core.getSlot0(pool.toId());
    }

    /// @dev Moves spot to exactly `target` (sqrt price), through the PoolSwapTest router.
    function _moveTo(uint160 target) internal {
        (uint160 s,) = _spot();
        if (s == target) return;
        bool down = target < s;
        router.swap(
            pool,
            SwapParams(down, down ? -int256(10_000 ether) : -int256(100_000_000e6), target),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _roundUp(int24 tick) internal view returns (int24) {
        int24 t = tick / spacing * spacing;
        return t < tick ? t + spacing : t;
    }
}

/// @dev Amendment 3.1 on a hook-referenced pair at the factory's cap. vault1's old position is out
/// of range. Upward: the honest price sits exactly on tick r (the reference), the curator signs a
/// recentre into a range whose lower edge is r + cap, just above the market, and the solver holding
/// the intent pushes spot to the top of tick r + cap (admitted: the vault compares whole ticks),
/// settles, and pushes spot back to the honest price. Downward, the mirror: the honest price sits at
/// the top of tick r, the range's upper edge is r - cap + 1, and the push goes to the bottom of tick
/// r - cap. Either way the push is just under cap + 1 ticks. Everything is valued at the honest price.
abstract contract RangeEdgeBase is CapPairFixture {
    struct Outcome {
        int256 attacker;
        int256 vault1;
        int256 vault2;
        uint256 charged;
    }

    uint256 internal honestPrice;
    uint160 internal honestSqrt;
    int24 internal ref;
    int24 internal edge;

    /// @dev The downward mirror.
    function _below() internal pure virtual returns (bool) {
        return false;
    }

    function setUp() public virtual override {
        super.setUp();
        if (_below()) {
            edge = (center - 1000) / spacing * spacing;
            ref = edge + cap - 1;
            honestSqrt = TickMath.getSqrtPriceAtTick(ref + 1) - 1;
        } else {
            edge = _roundUp(center + 1000);
            ref = edge - cap;
            honestSqrt = TickMath.getSqrtPriceAtTick(ref);
        }
        _next(1);
        _moveTo(honestSqrt);
        _next(1500);
        honestPrice = FullMath.mulDiv(honestSqrt, uint256(honestSqrt) * 1e18, uint256(1) << 192);
        (, int24 t,) = liquidityHook.read();
        (uint160 spotSqrt,) = _spot();
        require(t == ref && spotSqrt == honestSqrt, "honest price in tick r");
        if (_below()) require(vault1.position().lower > ref + 1, "vault1 out of range");
        else require(vault1.position().upper < ref, "vault1 out of range");
        require(vault2.position().lower < ref - cap - 1 && vault2.position().upper > ref + cap + 1, "vault2 in range");
    }

    function _value(uint256 a0, uint256 a1) internal view returns (int256) {
        return int256(FullMath.mulDiv(a0, honestPrice, 1e18) + a1);
    }

    function _vaultValue(StrategyVault v) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return _value(a0, a1);
    }

    function _mine() internal view returns (int256) {
        return _value(coin0.balanceOf(address(this)), coin1.balanceOf(address(this)));
    }

    /// @dev The curator's recentre. Upward into [edge, edge + width]: vault1 (all token1) sells
    /// token1 so that token0 is 82% of its value, inside the base-value and idle bounds for a range
    /// that sits above the market (the position is then all token0 and the token1 rest is idle).
    /// Downward into [edge - width, edge]: vault1 (all token0) sells token0 down to 18%.
    function _intent(int24 width) internal view returns (PairClearinghouse.Intent memory a) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 base = FullMath.mulDiv(a0, honestPrice, 1e18);
        if (_below()) {
            uint256 sell0 = FullMath.mulDiv(base - (base + a1) * 18 / 100, 1e18, honestPrice);
            a = intent(true, true, sell0, FullMath.mulDiv(sell0, honestPrice, 1e18) * 995 / 1000);
            (a.lower, a.upper) = (edge - width, edge);
        } else {
            uint256 sell = (base + a1) * 82 / 100 - base;
            a = intent(true, false, sell, FullMath.mulDiv(sell, 1e18, honestPrice) * 995 / 1000);
            (a.lower, a.upper) = (edge, edge + width);
        }
        a.nonce = 7;
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
    }

    function _pay(PairClearinghouse.Intent memory a, uint256 refPrice) internal pure returns (uint256) {
        return a.sellToken0
            ? FullMath.mulDivRoundingUp(a.sellAmount, refPrice, 1e18)
            : FullMath.mulDivRoundingUp(a.sellAmount, 1e18, refPrice);
    }

    function sandwich(uint160 pushTo, int24 width) external returns (Outcome memory o) {
        PairClearinghouse.Intent memory a = _intent(width);
        int256 me = _mine();
        int256 v1 = _vaultValue(vault1);
        int256 v2 = _vaultValue(vault2);
        uint256 budget = vault1.remainingBudgetQuote();
        _moveTo(pushTo);
        (uint256 refPrice,,) = liquidityHook.read();
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(_pay(a, refPrice), 0));
        _moveTo(honestSqrt);
        o.attacker = _mine() - me;
        o.vault1 = _vaultValue(vault1) - v1;
        o.vault2 = _vaultValue(vault2) - v2;
        o.charged = budget - vault1.remainingBudgetQuote();
    }

    /// @dev The farthest admitted push: upward the top of tick r + cap, one wei of sqrt price under
    /// r + cap + 1; downward the bottom of tick r - cap.
    function _topOfLastAdmittedTick() internal view returns (uint160) {
        return _below() ? TickMath.getSqrtPriceAtTick(ref - cap) : TickMath.getSqrtPriceAtTick(ref + cap + 1) - 1;
    }

    function _run(uint160 pushTo, int24 width) internal returns (bool ok, Outcome memory o) {
        uint256 snap = vm.snapshotState();
        try this.sandwich(pushTo, width) returns (Outcome memory r) {
            (ok, o) = (true, r);
        } catch (bytes memory err) {
            emit log_named_bytes(string.concat("  width ", vm.toString(width), ": refused"), err);
        }
        vm.revertToState(snap);
    }

    /// @dev Runs the control (no push) and the edge push for every width; returns the least
    /// vault1 change among accepted pushes and how many were negative.
    function _edgeRow(int24[] memory widths) internal returns (int256 least, uint256 negative, uint256 accepted) {
        least = type(int256).max;
        emit log_named_int("fee (pips)", int256(uint256(_fee())));
        emit log_named_int("cap (ticks)", cap);
        emit log_named_string("push", _below() ? "down" : "up");
        emit log_named_int("reference tick r minus center", ref - center);
        emit log_named_int("range edge minus r", edge - ref);
        emit log_named_int("pushed spot tick minus r (admitted when |.| <= cap)", TickMath.getTickAtSqrtPrice(_topOfLastAdmittedTick()) - ref);
        for (uint256 i; i < widths.length; ++i) {
            string memory w = vm.toString(widths[i]);
            (bool c, Outcome memory control) = _run(honestSqrt, widths[i]);
            require(c, "control settles");
            (bool ok, Outcome memory o) = _run(_topOfLastAdmittedTick(), widths[i]);
            if (!ok) continue;
            ++accepted;
            emit log_named_decimal_int(string.concat("  width ", w, ": control vault1 change (token1)"), control.vault1, 6);
            emit log_named_decimal_int(string.concat("  width ", w, ": edge push vault1 change (token1)"), o.vault1, 6);
            emit log_named_decimal_int(string.concat("  width ", w, ": edge push attacker change (token1)"), o.attacker, 6);
            emit log_named_decimal_int(string.concat("  width ", w, ": edge push vault2 change (token1)"), o.vault2, 6);
            emit log_named_uint(string.concat("  width ", w, ": budget charged (atoms)"), o.charged);
            int256 net = o.vault1 - control.vault1;
            emit log_named_decimal_int(string.concat("  width ", w, ": vault1 change net of the control (token1)"), net, 6);
            if (net < least) least = net;
            if (net < 0) ++negative;
        }
        emit log_named_decimal_int("least vault1 change net of the control (token1)", least, 6);
        emit log_named_uint("accepted edge pushes", accepted);
        emit log_named_uint("accepted edge pushes that cost vault1", negative);
    }

    function _holds(int24[] memory widths) internal {
        (int256 least, uint256 negative, uint256 accepted) = _edgeRow(widths);
        assertEq(accepted, widths.length, "every edge push is admitted");
        assertEq(negative, 0, "no admitted push-rebalance-push costs the rebalancing vault");
        assertGe(least, 0);
    }
}

/// @dev At fee 100 width 2 is refused by the inventory check at the pushed spot (InventoryLimitExceeded).
function feeWidths100() pure returns (int24[] memory w) {
    w = new int24[](5);
    (w[0], w[1], w[2], w[3], w[4]) = (6, 10, 20, 60, 120);
}

function feeWidths500() pure returns (int24[] memory w) {
    w = new int24[](5);
    (w[0], w[1], w[2], w[3], w[4]) = (20, 40, 100, 200, 600);
}

function feeWidths3000() pure returns (int24[] memory w) {
    w = new int24[](5);
    (w[0], w[1], w[2], w[3], w[4]) = (120, 180, 240, 600, 1200);
}

contract R2CapEdgeFee100Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function test_rangeEdgeAboveTheReferenceHoldsAtFee100() public {
        _holds(feeWidths100());
    }
}

contract R2CapEdgeFee500Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 500;
    }

    function _spacing() internal pure override returns (int24) {
        return 10;
    }

    function test_rangeEdgeAboveTheReferenceHoldsAtFee500() public {
        _holds(feeWidths500());
    }
}

contract R2CapEdgeFee3000Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function test_rangeEdgeAboveTheReferenceHoldsAtFee3000() public {
        _holds(feeWidths3000());
    }
}

contract R2CapEdgeBelowFee100Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function _below() internal pure override returns (bool) {
        return true;
    }

    function test_rangeEdgeBelowTheReferenceHoldsAtFee100() public {
        _holds(feeWidths100());
    }
}

contract R2CapEdgeBelowFee500Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 500;
    }

    function _spacing() internal pure override returns (int24) {
        return 10;
    }

    function _below() internal pure override returns (bool) {
        return true;
    }

    function test_rangeEdgeBelowTheReferenceHoldsAtFee500() public {
        _holds(feeWidths500());
    }
}

contract R2CapEdgeBelowFee3000Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function _below() internal pure override returns (bool) {
        return true;
    }

    function test_rangeEdgeBelowTheReferenceHoldsAtFee3000() public {
        _holds(feeWidths3000());
    }
}

contract R2CapEdgeFee10000Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 10_000;
    }

    function _spacing() internal pure override returns (int24) {
        return 200;
    }

    function test_rangeEdgeAboveTheReferenceHoldsAtFee10000() public {
        int24[] memory w = new int24[](4);
        (w[0], w[1], w[2], w[3]) = (400, 600, 1000, 2000);
        (, uint256 negative, uint256 accepted) = _edgeRow(w);
        assertGt(accepted, 0);
        assertEq(negative, 0, "at 1% the slack stays under the fee");
    }
}

/// @dev Fee 0 with a cap of 0 ticks, built by hand: spot must sit in the reference tick, yet a push
/// to the top of that tick earns the vault no fee to set against it. The factory refuses this pair
/// (fee below 100; R2FactoryCapTest).
contract R2CapEdgeFee0Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 0;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function _deviation() internal pure override returns (int24) {
        return 0;
    }

    function test_aHandBuiltFee0PairAtCapZeroCostsTheVault() public {
        int24[] memory w = new int24[](5);
        (w[0], w[1], w[2], w[3], w[4]) = (6, 10, 20, 60, 120);
        (int256 least, uint256 negative,) = _edgeRow(w);
        assertGt(negative, 0, "an admitted push-rebalance-push costs the rebalancing vault");
        assertLt(least, -1, "by more than one atom");
    }
}

/// @dev The flow route at the same edge: vault1 first recentres into [r + cap, r + cap + width] at
/// the honest price; a minute later the relayer of its FlowIntent pushes spot to the top of tick
/// r + cap, opens the flow (the re-add keeps the range) and pushes back.
contract R2CapEdgeFlowFee100Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function flowSandwich(uint160 pushTo, bool sell0, uint256 amount) external returns (Outcome memory o) {
        PairClearinghouse.Intent memory a = intent(true, sell0, amount, 1);
        a.nonce = 9;
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
        int256 me = _mine();
        int256 v1 = _vaultValue(vault1);
        int256 v2 = _vaultValue(vault2);
        _moveTo(pushTo);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        _moveTo(honestSqrt);
        o.attacker = _mine() - me;
        o.vault1 = _vaultValue(vault1) - v1;
        o.vault2 = _vaultValue(vault2) - v2;
    }

    function test_flowReAddAtTheEdgeDoesNotCostTheVault() public {
        int24[] memory w = new int24[](4);
        (w[0], w[1], w[2], w[3]) = (6, 10, 20, 120);
        uint256 accepted;
        for (uint256 i; i < w.length; ++i) {
            uint256 snap = vm.snapshotState();
            this.sandwich(honestSqrt, w[i]);
            _next(61);
            for (uint256 side; side < 2; ++side) {
                bool sell0 = side == 0;
                uint256 amount = sell0 ? 0.1 ether : 200e6;
                uint256 inner = vm.snapshotState();
                try this.flowSandwich(_topOfLastAdmittedTick(), sell0, amount) returns (Outcome memory o) {
                    ++accepted;
                    emit log_named_decimal_int(
                        string.concat("  width ", vm.toString(w[i]), sell0 ? " sell0" : " sell1", ": vault1 change (token1)"),
                        o.vault1,
                        6
                    );
                    assertGe(o.vault1, 0, "the re-add at the edge never costs vault1");
                } catch (bytes memory err) {
                    emit log_named_bytes(string.concat("  width ", vm.toString(w[i]), ": refused"), err);
                }
                vm.revertToState(inner);
            }
            vm.revertToState(snap);
        }
        emit log_named_uint("accepted flow sandwiches", accepted);
        assertGt(accepted, 0);
    }
}

/// @dev The honest price anywhere in the reference tick: it is placed a fraction of the way up the
/// tick (in tenths of its sqrt-price span), the mark stays on that tick, and everything is valued at
/// the honest price itself. Each row is net of the same rebalance settled without the push.
abstract contract RangeEdgeSubTick is RangeEdgeBase {
    function _placeHonest(uint256 tenths) internal {
        uint160 lo = TickMath.getSqrtPriceAtTick(ref);
        uint160 hi = TickMath.getSqrtPriceAtTick(ref + 1);
        uint160 target = lo + uint160(uint256(hi - lo) * tenths / 10);
        _moveTo(target);
        _next(5);
        (, int24 t,) = liquidityHook.read();
        require(t == ref, "the mark stays on the reference tick");
        honestSqrt = target;
        honestPrice = FullMath.mulDiv(target, uint256(target) * 1e18, uint256(1) << 192);
    }

    function _subTickRow(int24 width, uint256 maxTenths) internal returns (uint256 losing) {
        for (uint256 tenths; tenths <= maxTenths; ++tenths) {
            uint256 snap = vm.snapshotState();
            _placeHonest(tenths);
            (bool c, Outcome memory control) = _run(honestSqrt, width);
            (bool ok, Outcome memory o) = _run(_topOfLastAdmittedTick(), width);
            require(c && ok, "settles");
            int256 net = o.vault1 - control.vault1;
            emit log_named_decimal_int(
                string.concat("  honest price ", vm.toString(tenths), "/10 up tick r: vault1 change net of control (token1)"),
                net,
                6
            );
            if (net < 0) ++losing;
            vm.revertToState(snap);
        }
    }
}

contract R2CapEdgeSubTickFee100Test is RangeEdgeSubTick {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function test_edgeHoldsWhereverTheHonestPriceSitsInItsTickAtFee100() public {
        uint256 losing = _subTickRow(6, 9);
        emit log_named_uint("honest placements (of 10) where the edge push costs vault1", losing);
        assertEq(losing, 0);
    }
}

contract R2CapEdgeSubTickFee3000Test is RangeEdgeSubTick {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function test_edgeHoldsWhereverTheHonestPriceSitsInItsTickAtFee3000() public {
        uint256 losing = _subTickRow(120, 9);
        emit log_named_uint("honest placements (of 10) where the edge push costs vault1", losing);
        assertEq(losing, 0);
    }
}

/// @dev The fee-100 edge row with ten times the deposits in both vaults. At the old cap (fee / 100)
/// the loss scaled with the rebalance; at the factory's cap no width loses.
contract R2CapEdgeFee100TenfoldTest is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function _scale() internal pure override returns (uint256) {
        return 10;
    }

    function test_edgeHoldsWithTenfoldDepositsAtFee100() public {
        int24[] memory w = new int24[](3);
        (w[0], w[1], w[2]) = (6, 20, 120);
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        emit log_named_decimal_int("vault1 value before (token1)", _value(a0, a1), 6);
        _holds(w);
    }
}

/// @dev The fee-100, width-6 edge sandwich run by vault2's curator from its own address, with its
/// own tokens: it holds vault1's signed recentre (executeSingle has no caller check), pushes, settles
/// and pushes back. At the old cap its balance gained what vault1's shareholders lost; at the
/// factory's cap it pays the fees and vault1 gains.
contract R2CapPeerCuratorFee100Test is RangeEdgeBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    function test_peerCuratorAsSolverPaysTheFeesAtFee100() public {
        address peer = curatorAddress(false);
        coin0.mint(peer, 10_000 ether);
        coin1.mint(peer, 100_000_000e6);
        vm.startPrank(peer);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vm.stopPrank();
        PairClearinghouse.Intent memory a = _intent(6);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        int256 peerBefore = _value(coin0.balanceOf(peer), coin1.balanceOf(peer));
        int256 v1 = _vaultValue(vault1);
        vm.startPrank(peer);
        _moveTo(_topOfLastAdmittedTick());
        (uint256 refPrice,,) = liquidityHook.read();
        clearing.executeSingle(
            a, signature, PairClearinghouse.SingleFillPlan(FullMath.mulDivRoundingUp(a.sellAmount, 1e18, refPrice), 0)
        );
        _moveTo(honestSqrt);
        vm.stopPrank();
        int256 peerGain = _value(coin0.balanceOf(peer), coin1.balanceOf(peer)) - peerBefore;
        int256 v1Change = _vaultValue(vault1) - v1;
        emit log_named_decimal_int("vault2 curator's own balance change (token1)", peerGain, 6);
        emit log_named_decimal_int("vault1 change (token1)", v1Change, 6);
        assertLt(peerGain, 0, "the peer's curator pays the fees of the push and its return");
        assertGt(v1Change, 0, "vault1's shareholders gain");
    }
}

/// @dev A push held across blocks moves the reference 1 tick per second, and the cap is measured
/// from the reference. The solver holding vault1's signed recentre pushes spot up `hold` ticks,
/// waits `hold` seconds with no other swap (no third-party arbitrage is modelled), pushes to the
/// top of the last admitted tick, settles, and pushes spot back to the honest price. vault1's old
/// position is in range; it sells 0.1 token0 at the (higher) reference, which favours vault1, so
/// any loss comes from the displaced install.
abstract contract HeldPushBase is CapPairFixture {
    struct Outcome {
        int256 attacker;
        int256 vault1;
        int256 vault2;
    }

    uint256 internal honestPrice;
    uint160 internal honestSqrt;
    int24 internal ref;

    function setUp() public virtual override {
        super.setUp();
        _next(100);
        _moveTo(TickMath.getSqrtPriceAtTick(currentTick));
        _next(100);
        (honestSqrt, ref) = _spot();
        honestPrice = FullMath.mulDiv(honestSqrt, uint256(honestSqrt) * 1e18, uint256(1) << 192);
        (, int24 t,) = liquidityHook.read();
        require(t == ref, "mark on the honest tick");
        require(vault1.position().lower < ref && vault1.position().upper > ref, "vault1 in range");
    }

    function _value(StrategyVault v) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return int256(FullMath.mulDiv(a0, honestPrice, 1e18) + a1);
    }

    function _mine() internal view returns (int256) {
        return int256(FullMath.mulDiv(coin0.balanceOf(address(this)), honestPrice, 1e18) + coin1.balanceOf(address(this)));
    }

    function held(int24 hold, int24 halfWidth) external returns (Outcome memory o) {
        PairClearinghouse.Intent memory a = intent(true, true, 0.1 ether, FullMath.mulDiv(0.1 ether, honestPrice, 1e18) * 995 / 1000);
        int24 mid = ref / spacing * spacing;
        (a.lower, a.upper, a.nonce) = (mid - halfWidth, mid + halfWidth, 5);
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
        int256 me = _mine();
        int256 v1 = _value(vault1);
        int256 v2 = _value(vault2);
        if (hold != 0) {
            _moveTo(TickMath.getSqrtPriceAtTick(ref + hold));
            _next(uint256(uint24(hold)));
        }
        _moveTo(TickMath.getSqrtPriceAtTick(ref + hold + cap + 1) - 1);
        (uint256 refPrice, int24 refTick,) = liquidityHook.read();
        require(refTick == ref + hold, "the reference followed the held push");
        clearing.executeSingle(
            a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(FullMath.mulDivRoundingUp(0.1 ether, refPrice, 1e18), 0)
        );
        _moveTo(honestSqrt);
        o.attacker = _mine() - me;
        o.vault1 = _value(vault1) - v1;
        o.vault2 = _value(vault2) - v2;
    }

    function _row(int24 hold, int24[] memory halfWidths) internal returns (uint256 losing, int256 least) {
        least = type(int256).max;
        for (uint256 i; i < halfWidths.length; ++i) {
            uint256 snap = vm.snapshotState();
            string memory at = string.concat("  hold ", vm.toString(hold), " s, half-width ", vm.toString(halfWidths[i]));
            try this.held(hold, halfWidths[i]) returns (Outcome memory o) {
                emit log_named_decimal_int(string.concat(at, ": vault1 (token1)"), o.vault1, 6);
                emit log_named_decimal_int(string.concat(at, ": attacker (token1)"), o.attacker, 6);
                if (o.vault1 < 0) ++losing;
                if (o.vault1 < least) least = o.vault1;
            } catch (bytes memory err) {
                emit log_named_bytes(string.concat(at, ": refused"), err);
            }
            vm.revertToState(snap);
        }
    }
}

contract R2HeldPushFee100Test is HeldPushBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }

    /// @notice Stated limit (Amendment 3.5, held push). At the factory's cap (0 ticks at fee 100) a
    /// one-second hold no longer costs the recentring vault in these shapes; two seconds does.
    function test_statedLimit_pushHeldTwoSecondsCostsTheRecentringVaultAtFee100() public {
        int24[] memory w = new int24[](4);
        (w[0], w[1], w[2], w[3]) = (20, 50, 100, 300);
        (uint256 atZero,) = _row(0, w);
        (uint256 atOne, int256 leastOne) = _row(1, w);
        (uint256 atTwo, int256 leastTwo) = _row(2, w);
        emit log_named_uint("hold 0: recentres that cost vault1", atZero);
        emit log_named_uint("hold 1 s: recentres that cost vault1", atOne);
        emit log_named_uint("hold 2 s: recentres that cost vault1", atTwo);
        emit log_named_decimal_int("hold 1 s: least vault1 change (token1)", leastOne, 6);
        emit log_named_decimal_int("hold 2 s: least vault1 change (token1)", leastTwo, 6);
        assertEq(atZero, 0, "inside one block the cap holds for ranges around the market");
        assertEq(atOne, 0, "one second of hold does not cost the recentring vault here");
        assertGt(atTwo, 0, "two seconds of hold costs the recentring vault");
    }
}

contract R2HeldPushFee3000Test is HeldPushBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function test_heldPushAtFee3000() public {
        int24[] memory w = new int24[](3);
        (w[0], w[1], w[2]) = (120, 300, 600);
        (uint256 atZero,) = _row(0, w);
        (uint256 atThirty,) = _row(30, w);
        (uint256 atSixty, int256 leastSixty) = _row(60, w);
        emit log_named_uint("hold 0: recentres that cost vault1", atZero);
        emit log_named_uint("hold 30 s: recentres that cost vault1", atThirty);
        emit log_named_uint("hold 60 s: recentres that cost vault1", atSixty);
        emit log_named_decimal_int("hold 60 s: least vault1 change (token1)", leastSixty, 6);
        assertEq(atZero, 0);
    }
}

/// @dev Amendment 3.1 at the factory: a hook-referenced pair needs fee >= 100 and both mandates'
/// maxSpotDeviation at most fee / 100 - 1 ticks. (Inherits the factory fixture, so the factory suite
/// runs a second time under this contract.)
contract R2FactoryCapTest is FactoryTest {
    function _mine() internal view returns (bytes32) {
        bytes32 creationHash = keccak256(bytes.concat(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(core, factory)));
        VennorFactory.PairConfig memory c = cfg;
        VennorFactory.Seed[2] memory s = seeds;
        uint256 start;
        assembly ("memory-safe") { start := mload(0x40) }
        for (uint256 n; n < 250_000; ++n) {
            c.salt = bytes32(n);
            bytes32 id = keccak256(
                abi.encode(bytes32("Vennor-v1"), block.chainid, address(factory), address(this), c, s, BUILD_ID)
            );
            address hook = Create2.computeAddress(keccak256(abi.encode(id, bytes32("hook"))), creationHash, address(hookDeployer));
            if ((uint160(hook) & Hooks.ALL_HOOK_MASK) == VENNOR_HOOK_FLAGS) return c.salt;
            assembly ("memory-safe") { mstore(0x40, start) }
        }
        revert("no salt");
    }

    function _configure(uint24 fee, int24 spacing, int24 cap0, int24 cap1) internal {
        cfg.oracle = IReferenceOracle(address(0));
        cfg.fee = fee;
        cfg.tickSpacing = spacing;
        cfg.mandates[0].maxSpotDeviation = cap0;
        cfg.mandates[1].maxSpotDeviation = cap1;
    }

    function _refused(uint24 fee, int24 spacing, int24 cap0, int24 cap1) internal {
        _configure(fee, spacing, cap0, cap1);
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.predictPair(cfg, seeds, address(this));
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.createPair(cfg, seeds);
    }

    function _create(uint24 fee, int24 spacing, int24 cap) internal returns (VennorFactory.Deployment memory d) {
        _configure(fee, spacing, cap, cap);
        cfg.salt = _mine();
        d = factory.createPair(cfg, seeds);
    }

    /// At fees 100, 500 and 3000 (spacing 1, 10, 60) the cap fee / 100 - 1 is accepted and one tick
    /// more is refused on either mandate.
    function test_factoryCapBoundariesAtFees100_500_3000() public {
        uint24[3] memory fees = [uint24(100), 500, 3000];
        int24[3] memory spacings = [int24(1), 10, 60];
        for (uint256 k; k < 3; ++k) {
            int24 cap = int24(uint24(fees[k] / 100)) - 1;
            _refused(fees[k], spacings[k], cap + 1, cap);
            _refused(fees[k], spacings[k], cap, cap + 1);
            uint256 snap = vm.snapshotState();
            VennorFactory.Deployment memory d = _create(fees[k], spacings[k], cap);
            assertEq(StrategyVault(d.vaults[0]).mandate().maxSpotDeviation, cap);
            assertEq(StrategyVault(d.vaults[1]).mandate().maxSpotDeviation, cap);
            assertEq(StrategyVault(d.vaults[0]).oracle(), d.hook);
            assertEq(StrategyVault(d.vaults[1]).poolKey().fee, fees[k]);
            vm.revertToState(snap);
        }
    }

    function test_factoryRefusesTheFee100PairAtACapOfOneTick() public {
        _refused(100, 1, 1, 1);
        _create(100, 1, 0);
    }

    function test_factoryRefusesAHookReferencedPairBelowFee100() public {
        _refused(0, 1, 0, 0);
        _refused(99, 1, 0, 0);
        _refused(1, 1, 0, 0);
    }

    /// The fee floor is the hook-referenced pair's: an external-oracle pair at fee 99 is still created.
    function test_externalOraclePairBelowFee100IsCreated() public {
        cfg.fee = 99;
        cfg.tickSpacing = 1;
        cfg.salt = _mine();
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        assertEq(StrategyVault(d.vaults[0]).poolKey().fee, 99);
        assertEq(StrategyVault(d.vaults[0]).oracle(), address(oracle));
    }
}

/// @dev Amendment 2.2 under states a stranger or the curator can create: claims donated before
/// the first flow, alternating directions, a pause inside a flow, and a full exit with a flow open.
contract R2SeedTest is NativeFixture, IUnlockCallback {
    PoolSwapTest internal router;
    address internal stranger = address(0x5157);

    function setUp() public override {
        super.setUp();
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    function _donateClaims(address to, bool token0, uint256 amount) internal {
        core.unlock(abi.encode(to, Currency.wrap(address(token0 ? coin0 : coin1)), amount));
    }

    function _claims(StrategyVault v) internal view returns (uint256 c0, uint256 c1) {
        c0 = core.balanceOf(address(v), uint160(address(coin0)));
        c1 = core.balanceOf(address(v), uint160(address(coin1)));
    }

    function _swap(bool zeroForOne, int256 amount) internal {
        router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _open(bool sell0, uint256 amount, uint256 nonce) internal {
        PairClearinghouse.Intent memory a =
            intent(true, sell0, amount, sell0 ? amount * QUOTE / 1e18 * 99 / 100 : amount * 1e18 / QUOTE * 99 / 100);
        a.nonce = nonce;
        a.lower = vault1.position().lower;
        a.upper = vault1.position().upper;
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
    }

    function _counted() internal view returns (uint256 a0, uint256 a1) {
        (a0, a1) = vault1.totalAssets();
    }

    /// Claims of the buy token donated before the first flow stand in for the seed: no atom moves,
    /// the donation is neither bought nor redeemed, and the first fill writes a non-zero slot.
    function test_claimsDonatedBeforeTheFirstFlowAreNotSeededCountedOrRedeemed() public {
        _donateClaims(address(vault1), false, 7);
        (uint256 t0, uint256 t1) = _counted();
        _open(true, 1 ether, 11);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether);
        assertEq(c1, 7, "no seed when the donation already fills the slot");
        (uint256 u0, uint256 u1) = _counted();
        // the open removes and re-adds the position, which moves each total by at most rounding
        assertApproxEqAbs(u0, t0, 2);
        assertApproxEqAbs(u1, t1, 2, "the donation is not counted");
        _swap(false, -500e6);
        (, c1) = _claims(vault1);
        assertEq(c1, 500e6 + 7);
        (, uint256 v1) = _counted();
        assertEq(v1, u1 + 500e6, "bought counted, donation not");
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 7, "the donation is not redeemed");
        vm.warp(block.timestamp + 61);
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        _open(true, 1 ether, 12);
        (, c1) = _claims(vault1);
        assertEq(c1, 7, "still no seed on the second flow");
    }

    /// Directions alternate, a pause cuts the first flow, the second flow is open when the last
    /// shareholder exits: the exit pays exactly what totalAssets counted and only the two seeds stay.
    function test_seedsAcrossAlternationPauseAndFullExit() public {
        _open(true, 1 ether, 21);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c1, 1, "token1 seeded");
        _swap(false, -400e6);
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        _swap(false, -400e6);
        (, uint256 afterPause) = _claims(vault1);
        assertEq(afterPause, 400e6 + 1, "the pause stopped fills");
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0, "unsold escrow redeemed through the held allowance");
        assertEq(c1, 1, "only the token1 seed is left");
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(false);
        vm.warp(block.timestamp + 61);
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        _open(false, 1000e6, 22);
        (c0, c1) = _claims(vault1);
        assertEq(c0, 1, "token0 seeded");
        assertEq(c1, 1000e6 + 1);
        _swap(true, int256(300e6));
        (uint256 t0, uint256 t1) = _counted();
        vm.startPrank(investor1);
        (uint256 out0, uint256 out1) = vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        emit log_named_uint("counted token0 before the exit", t0);
        emit log_named_uint("paid token0", out0);
        emit log_named_uint("counted token1 before the exit", t1);
        emit log_named_uint("paid token1", out1);
        assertApproxEqAbs(out0, t0, 2, "the exit pays what was counted");
        assertApproxEqAbs(out1, t1, 2, "the exit pays what was counted");
        assertEq(uint256(vault1.phase()), uint256(VennorTypes.Phase.Closed));
        (c0, c1) = _claims(vault1);
        assertEq(c0, 1);
        assertEq(c1, 1);
        (bool active,,,) = liquidityHook.orders(0);
        assertFalse(active, "the hook order is gone");
    }
}
