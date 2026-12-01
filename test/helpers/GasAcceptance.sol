// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {VennorHook} from "src/VennorHook.sol";

/// @dev Amendment 2.1, acceptance test 3's regression guard on the fill's extra gas: the largest
/// value of (least gas with the order) - (least gas on the order-free twin) over all 34 caller and
/// shape rows, plus 10%. Measured with forge 1.10.1 and solar 0.3.1 on the source at 64240ce: the
/// largest was 113,588, PoolSwapTest, the builders' scenario 0 with both orders posted directly
/// (each fill mints the vault's first token1 claim). 113,588 x 1.1 = 124,946.8, rounded up.
int256 constant FILL_GAS_GUARD = 124_947;

/// @dev Amendment 2.1, acceptance tests 1 to 3 for one caller and swap shape. Gas values are the
/// execution gas forwarded to the caller inside the test: no 21,000 intrinsic, no calldata.
abstract contract GasAcceptance is Test {
    uint256 internal constant AMPLE_GAS = 5_000_000;
    uint256 internal constant LOWEST_SAMPLE = 21_000;
    uint256 internal constant SAMPLES_BELOW = 25;
    uint256 internal constant STEP_ABOVE = 250;

    struct Acceptance {
        uint256 least;
        uint256 leastTwin;
        bool fills;
        uint256 samplesBelow;
        uint256 successesBelow;
        uint256 highestSuccessBelow;
        uint256 samplesAbove;
        uint256 failuresAbove;
        uint256 firstFailureAbove;
        uint256 lastFailureAbove;
        uint256 fillMismatchesAbove;
        uint256 firstFillMismatchAbove;
        bool sentOk;
        bool sentFilled;
        bool sentOrderFilledEvent;
    }

    /// @dev One attempt of the swap at a gas limit: whether it succeeded and whether claims moved.
    function _try(uint256 gasLimit) internal virtual returns (bool ok, bool filled);

    function _revertTo(uint256 snap) internal virtual;

    /// @dev Bisected least gas at which the swap from this state succeeds.
    function _leastGas(uint256 snap) internal returns (uint256 lo) {
        lo = LOWEST_SAMPLE;
        uint256 hi = AMPLE_GAS;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            _revertTo(snap);
            (bool ok,) = _try(mid);
            if (ok) hi = mid;
            else lo = mid + 1;
        }
    }

    /// @dev Runs tests 1 and 2 on the order-present state and measures the twin. Nothing is
    /// asserted here, so a row that breaks a property can be pinned with its gas values.
    function _acceptance(uint256 order, uint256 twin, address hook) internal returns (Acceptance memory a) {
        _revertTo(order);
        (bool ok, bool filled) = _try(AMPLE_GAS);
        assertTrue(ok, "the order-present swap succeeds with ample gas");
        a.fills = filled;
        a.least = _leastGas(order);
        a.leastTwin = _leastGas(twin);
        for (uint256 i; i < SAMPLES_BELOW; ++i) {
            uint256 x = LOWEST_SAMPLE + (a.least - 1 - LOWEST_SAMPLE) * i / (SAMPLES_BELOW - 1);
            _revertTo(order);
            (ok,) = _try(x);
            ++a.samplesBelow;
            if (ok) {
                ++a.successesBelow;
                a.highestSuccessBelow = x;
            }
        }
        for (uint256 x = a.least; x <= a.least * 3 / 2; x += STEP_ABOVE) {
            _revertTo(order);
            (ok, filled) = _try(x);
            ++a.samplesAbove;
            if (!ok) {
                if (a.failuresAbove == 0) a.firstFailureAbove = x;
                a.lastFailureAbove = x;
                ++a.failuresAbove;
            } else if (filled != a.fills) {
                if (a.fillMismatchesAbove == 0) a.firstFillMismatchAbove = x;
                ++a.fillMismatchesAbove;
            }
        }
        // test 2: the bisected estimate, sent unchanged
        _revertTo(order);
        vm.recordLogs();
        (a.sentOk, a.sentFilled) = _try(a.least);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == hook && logs[i].topics[0] == VennorHook.OrderFilled.selector) {
                a.sentOrderFilledEvent = true;
            }
        }
    }

    /// @dev Logs the row and asserts tests 1 to 3.
    function _assertAcceptance(string memory caller, string memory shape, string memory seeded, Acceptance memory a)
        internal
    {
        int256 diff = int256(a.least) - int256(a.leastTwin);
        emit log_string(
            string.concat(
                "ROW | ", caller, " | ", shape, " | ", seeded, " | ", vm.toString(a.least), " | ",
                vm.toString(a.leastTwin), " | ", vm.toString(diff), " | fills ", a.fills ? "yes" : "no"
            )
        );
        emit log_named_uint("sampled limits below L that succeed", a.successesBelow);
        emit log_named_uint("sampled limits from L to 1.5 L", a.samplesAbove);
        emit log_named_uint("of which revert", a.failuresAbove);
        emit log_named_uint("of which succeed with a different fill outcome", a.fillMismatchesAbove);
        assertEq(a.successesBelow, 0, "test 1: fails at every sampled limit below L");
        assertEq(a.failuresAbove, 0, "test 1: succeeds at every limit from L to 1.5 L, step 250");
        assertEq(a.fillMismatchesAbove, 0, "test 1: fills at every sampled limit from L when the gates pass");
        assertGe(a.samplesBelow, 20);
        assertTrue(a.sentOk, "test 2: the estimate sent unchanged succeeds");
        assertEq(a.sentFilled, a.fills, "test 2: and fills when the gates pass");
        assertEq(a.sentOrderFilledEvent, a.fills, "test 2: OrderFilled when the gates pass");
        assertLe(diff, FILL_GAS_GUARD, "test 3: the fill's extra gas stays under the guard");
    }
}
