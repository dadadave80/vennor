// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowHookBase} from "test/FlowHook.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev The relayer of a signed FlowIntent pushes spot down by n ticks, waits n seconds
/// so the 1 tick/s reference follows, opens the flow (P0 and the limit are now n ticks
/// below the market), buys the whole order and pushes spot back. The curator signed a
/// 1% band and a minimum output 1% under the market. No other trader acts during the
/// wait, so the cost of holding the price against arbitrage is not modelled.
contract RefuteHeldPushTest is FlowHookBase {
    struct Outcome {
        int256 attacker;
        int256 vault1;
        int256 vault2;
        uint256 flowLoss;
        uint256 budgetCharged;
        uint256 sold;
    }

    uint256 internal honestPrice;
    uint160 internal honestSqrt;
    int24 internal honestTick;

    function setUp() public override {
        super.setUp();
        _activateBoth();
        _swapExact(true, -0.001 ether);
        _next(12);
        (honestSqrt, honestTick) = _spot();
        (honestPrice,,) = liquidityHook.read();
    }

    function _value(uint256 a0, uint256 a1) internal view returns (int256) {
        return int256(FullMath.mulDiv(a0, honestPrice, 1e18) + a1);
    }

    function _vaultValue(StrategyVault v) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        (uint256 c0, uint256 c1) = _claims(v);
        return _value(a0 + c0, a1 + c1);
    }

    function _mine() internal view returns (int256) {
        return _value(coin0.balanceOf(address(this)), coin1.balanceOf(address(this)));
    }

    function _moveTo(uint160 target) internal {
        (uint160 s,) = _spot();
        if (s == target) return;
        bool down = target < s;
        router.swap(
            pool,
            SwapParams(down, down ? -int256(1000 ether) : -int256(1_000_000e6), target),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _flowIntent(uint256 amount) internal view returns (PairClearinghouse.Intent memory a) {
        a = intent(true, true, amount, FullMath.mulDiv(amount, honestPrice * 99 / 100, 1e18));
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
        a.validAfter = uint64(vm.getBlockTimestamp());
        a.deadline = uint64(vm.getBlockTimestamp() + 600);
    }

    function heldPush(int24 n, uint256 amount) external returns (Outcome memory o) {
        int256 me = _mine();
        int256 v1 = _vaultValue(vault1);
        int256 v2 = _vaultValue(vault2);
        uint256 budget = vault1.remainingBudgetQuote();
        if (n != 0) {
            _moveTo(TickMath.getSqrtPriceAtTick(honestTick - n));
            _next(uint256(uint24(n)));
        }
        PairClearinghouse.Intent memory a = _flowIntent(amount);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        // the block's first swap buys the whole order at the displaced spot
        _swapExact(false, int256(amount));
        (uint256 left,) = _claims(vault1);
        o.sold = amount - left;
        _moveTo(honestSqrt);
        vm.recordLogs();
        vm.prank(vm.addr(MANAGER_KEY_1));
        vault1.closeFlow();
        (,,, o.flowLoss) = FlowLogs.flowClosed(vm.getRecordedLogs(), address(vault1));
        o.attacker = _mine() - me;
        o.vault1 = _vaultValue(vault1) - v1;
        o.vault2 = _vaultValue(vault2) - v2;
        o.budgetCharged = budget - vault1.remainingBudgetQuote();
    }

    function _log(int24 n, uint256 amount, Outcome memory o, int256 base) internal {
        emit log_named_int("held push (ticks = seconds)", n);
        emit log_named_decimal_uint("  order size (token0)", amount, 18);
        emit log_named_decimal_uint("  order sold (token0)", o.sold, 18);
        emit log_named_decimal_int("  attacker result (token1 at the market)", o.attacker, 6);
        emit log_named_decimal_int("  vault1 change (token1)", o.vault1, 6);
        emit log_named_decimal_int("  vault1 change, bps of vault1", o.vault1 * 1_000_000 / base, 2);
        emit log_named_decimal_int("  vault2 change (token1)", o.vault2, 6);
        emit log_named_decimal_uint("  flowLoss in FlowClosed (token1)", o.flowLoss, 6);
        emit log_named_decimal_uint("  loss budget charged (token1)", o.budgetCharged, 6);
    }

    function test_controlHonestOpenAndFillPaysTheVaultTheFee() public {
        int256 base = _vaultValue(vault1);
        Outcome memory o = this.heldPush(0, 3 ether);
        _log(0, 3 ether, o, base);
        assertEq(o.sold, 3 ether);
        assertGt(o.vault1, 0, "an honest fill earns vault1 the fee");
    }

    /// @notice Econ F3, accepted behaviour (spec stated limit: the signed band and minBuyAmount are
    /// the only outside ties on a flow). The relayer's held push sells the order inside the
    /// curator's band, below the market, and nothing reaches FlowClosed.loss or the budget.
    function test_EconF3_statedLimit_heldPushSellsInsideTheSignedBand() public {
        int256 base = _vaultValue(vault1);
        int24[3] memory pushes = [int24(30), 60, 99];
        uint256[4] memory sizes = [uint256(3 ether), 4 ether, 4.5 ether, 5 ether];
        int256 best = type(int256).min;
        Outcome memory bestOutcome;
        for (uint256 i; i < pushes.length; ++i) {
            for (uint256 j; j < sizes.length; ++j) {
                uint256 snap = vm.snapshotState();
                try this.heldPush(pushes[i], sizes[j]) returns (Outcome memory o) {
                    _log(pushes[i], sizes[j], o, base);
                    if (o.attacker > best) (best, bestOutcome) = (o.attacker, o);
                } catch (bytes memory err) {
                    emit log_named_int("reverted at push", pushes[i]);
                    emit log_named_bytes("  reason", err);
                }
                vm.revertToState(snap);
            }
        }
        assertGe(bestOutcome.sold, 4 ether, "the whole order fills");
        assertGt(bestOutcome.attacker, 0, "the relayer profits");
        assertLt(bestOutcome.vault1, 0, "vault1 loses at the market price");
        assertEq(bestOutcome.flowLoss, 0, "the flow reports no loss at P0");
        assertEq(bestOutcome.budgetCharged, 0, "nothing reaches the loss budget");
    }
}
