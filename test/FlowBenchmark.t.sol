// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {BenchmarkEvidence} from "test/helpers/BenchmarkEvidence.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";

/// @dev The standalone Intent, opened as a flow first: one public swap is absorbed whole by the
/// resting order, so the pool price and the reference stay as in `standalone`, then
/// `executeSingle` settles the remainder. Only the settlement call is measured.
contract FlowBenchmarkTest is BenchmarkEvidence {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function testBenchmarkFlowThenSettle() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent[] memory intents = new PairClearinghouse.Intent[](1);
        intents[0] = a;
        PoolSwapTest router = new PoolSwapTest(core);
        address trader = address(0x7777);
        coin1.mint(trader, 500e6);
        vm.prank(trader);
        coin1.approve(address(router), 500e6);

        vm.recordLogs();
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        (uint160 sqrtBefore,,,) = core.getSlot0(pool.toId());
        vm.prank(trader);
        router.swap(
            pool, SwapParams(false, -500e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), ""
        );
        Vm.Log[] memory fills = vm.getRecordedLogs();
        (uint160 sqrtAfter,,,) = core.getSlot0(pool.toId());
        assertEq(sqrtAfter, sqrtBefore, "the order absorbs the whole swap");

        bytes memory signature = sign(a, MANAGER_KEY_1);
        PairClearinghouse.SingleFillPlan memory plan = PairClearinghouse.SingleFillPlan(1994e6, 0);
        Balances memory beforeState = _balances();
        uint256 peerEpoch = vault2.positionEpoch();
        vm.recordLogs();
        uint256 start = gasleft();
        bytes32 batch = clearing.executeSingle(a, signature, plan);
        uint256 used = start - gasleft();
        Measurement memory measurement = Measurement(
            batch,
            used,
            "flow-then-settle",
            "single",
            "test/FlowBenchmark.t.sol:FlowBenchmarkTest::testBenchmarkFlowThenSettle()"
        );
        (Leg[] memory legs,, FlowLeg[] memory flows) = _record(measurement, intents, beforeState, fills);
        assertGt(flows[0].sell, 0);
        assertEq(flows[0].buy, 500e6);
        assertEq(legs[0].residualSell + flows[0].sell, a.sellAmount);
        // The solver's whole-leg quote, scaled to what the flow left (Amendment 2.4).
        assertEq(legs[0].residualBuy, (plan.residualBuy * legs[0].residualSell + a.sellAmount - 1) / a.sellAmount);
        assertEq(legs[0].fee, plan.feeQuote);
        assertEq(vault2.positionEpoch(), peerEpoch);
        assertEq(vault2.remainingBudgetQuote(), beforeState.budget[1]);
    }
}
