// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BenchmarkEvidence} from "test/helpers/BenchmarkEvidence.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

contract StandaloneBenchmarkTest is BenchmarkEvidence {
    function testBenchmarkStandalone() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent[] memory intents = new PairClearinghouse.Intent[](1);
        intents[0] = a;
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
            "standalone",
            "standalone-weth-usdc-v1",
            "test/StandaloneBenchmark.t.sol:StandaloneBenchmarkTest::testBenchmarkStandalone()"
        );
        (Leg[] memory legs,) = _record(measurement, intents, beforeState);
        assertEq(legs[0].residualSell, a.sellAmount);
        assertEq(legs[0].residualBuy, plan.residualBuy);
        assertEq(legs[0].fee, plan.feeQuote);
        assertEq(vault2.positionEpoch(), peerEpoch);
        assertEq(vault2.remainingBudgetQuote(), beforeState.budget[1]);
        assertFalse(clearing.nonceUsed(address(vault2), a.nonce));
    }
}
