// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {NativeFixture} from "./helpers/NativeFixture.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorTypes} from "src/VennorTypes.sol";

contract SettlementIdentityTest is NativeFixture {
    function test_pairedBatchHasOneTerminalLogAcrossRetryAndReplay() public {
        (VennorTypes.Intent memory a, VennorTypes.Intent memory b) = pair();
        bytes memory signatureA = sign(a, MANAGER_KEY_1);
        bytes memory signatureB = sign(b, MANAGER_KEY_2);
        VennorTypes.FillPlan memory plan = crossedFill();

        vm.recordLogs();
        refFeed.set(QUOTE + 1, currentTick, uint64(block.timestamp));
        vm.expectRevert(PairClearinghouse.PriceOutsideIntent.selector);
        clearing.execute(a, b, signatureA, signatureB, plan);
        assertFalse(clearing.nonceUsed(a.vault, a.nonce));
        assertFalse(clearing.nonceUsed(b.vault, b.nonce));

        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        bytes32 batchId = clearing.execute(a, b, signatureA, signatureB, plan);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, signatureA, signatureB, plan);

        _assertOneTerminalLog(vm.getRecordedLogs(), PairClearinghouse.BatchSettled.selector, batchId);
    }

    function test_singleBatchHasOneTerminalLogAcrossRetryAndReplay() public {
        _checkSingle(false);
    }

    function test_resumedBatchHasOneTerminalLogAcrossRetryAndReplay() public {
        _checkSingle(true);
    }

    function _checkSingle(bool _resume) private {
        VennorTypes.Intent memory order = intent(true, true, 1 ether, 1990e6);
        bytes memory signature = sign(order, MANAGER_KEY_1);
        VennorTypes.SingleFillPlan memory plan = VennorTypes.SingleFillPlan(1995e6, 0);
        if (_resume) clearing.openFlow(order, signFlow(order, MANAGER_KEY_1));

        vm.recordLogs();
        refFeed.set(QUOTE + 1, currentTick, uint64(block.timestamp));
        vm.expectRevert(PairClearinghouse.PriceOutsideIntent.selector);
        clearing.executeSingle(order, signature, plan);
        assertEq(clearing.nonceUsed(order.vault, order.nonce), _resume);
        (bool stillOpen,,,,,) = vault1.flow();
        assertEq(stillOpen, _resume);

        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        bytes32 batchId = clearing.executeSingle(order, signature, plan);
        (bool open,,,,,) = vault1.flow();
        assertFalse(open);
        assertTrue(clearing.nonceUsed(order.vault, order.nonce));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(order, signature, plan);

        _assertOneTerminalLog(vm.getRecordedLogs(), PairClearinghouse.SingleSettled.selector, batchId);
    }

    function _assertOneTerminalLog(Vm.Log[] memory _logs, bytes32 _selector, bytes32 _batchId) private view {
        uint256 terminals;
        for (uint256 i; i < _logs.length; ++i) {
            Vm.Log memory entry = _logs[i];
            if (entry.emitter != address(clearing) || entry.topics[0] != _selector) continue;
            assertEq(entry.topics[1], _batchId);
            ++terminals;
        }
        assertEq(terminals, 1);
    }
}
