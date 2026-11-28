// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BenchmarkEvidence} from "test/helpers/BenchmarkEvidence.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

contract BenchmarkTest is BenchmarkEvidence {
    function testBenchmarkCrossed() public {
        _benchmark(true, false, "testBenchmarkCrossed()");
    }

    function testBenchmarkCrossingDisabled() public {
        _benchmark(false, false, "testBenchmarkCrossingDisabled()");
    }

    function testBenchmarkSameDirectionEnabled() public {
        _benchmark(true, true, "testBenchmarkSameDirectionEnabled()");
    }

    function testBenchmarkSameDirectionDisabled() public {
        _benchmark(false, true, "testBenchmarkSameDirectionDisabled()");
    }

    function _benchmark(bool crossing, bool sameDirection, string memory testName) private {
        PairClearinghouse.Intent[] memory intents = new PairClearinghouse.Intent[](2);
        intents[0] = intent(true, true, 1 ether, 1990e6);
        intents[1] = sameDirection ? intent(false, true, 0.5 ether, 995e6) : intent(false, false, 1600e6, 0.79 ether);
        PairClearinghouse.FillPlan memory plan =
            crossing ? crossedFill() : PairClearinghouse.FillPlan(false, 1994e6, 0.7976 ether, 0, 0);
        if (sameDirection) plan = PairClearinghouse.FillPlan(crossing, 1994e6, 997e6, 0, 0);
        Balances memory beforeState = _balances();
        (bytes32 batch, uint256 used) = _measurePair(intents, plan);
        string memory id = sameDirection
            ? (crossing ? "same-direction-enabled" : "same-direction-disabled")
            : (crossing ? "crossed" : "crossing-disabled");
        Measurement memory measurement = Measurement(
            batch,
            used,
            id,
            sameDirection ? "same-direction-1-plus-0.5-v1" : "weth-usdc-1-vs-0.8-v1",
            string.concat("test/Benchmark.t.sol:BenchmarkTest::", testName)
        );
        (Leg[] memory legs, Completion memory terminal) = _record(measurement, intents, beforeState);
        assertEq(terminal.crossing, crossing);
        assertEq(terminal.matched0, crossing && !sameDirection ? 0.8 ether : 0);
        assertEq(terminal.matched1, crossing && !sameDirection ? 1600e6 : 0);
        assertEq(legs[0].residualBuy, plan.residualBuyA);
        assertEq(legs[1].residualBuy, plan.residualBuyB);
        assertEq(legs[0].fee, plan.feeAQuote);
        assertEq(legs[1].fee, plan.feeBQuote);
    }

    function _measurePair(PairClearinghouse.Intent[] memory intents, PairClearinghouse.FillPlan memory plan)
        private
        returns (bytes32 batch, uint256 used)
    {
        bytes memory sa = sign(intents[0], MANAGER_KEY_1);
        bytes memory sb = sign(intents[1], MANAGER_KEY_2);
        vm.recordLogs();
        uint256 start = gasleft();
        batch = clearing.execute(intents[0], intents[1], sa, sb, plan);
        used = start - gasleft();
    }
}
