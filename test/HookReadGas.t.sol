// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowHookBase} from "test/FlowHook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

/// @notice VennorHook.read() returns the stored mark in the block a swap wrote it, and reads
/// slot0 and in-range liquidity in any later block. A settlement estimated in the mark's block
/// and mined in the next one therefore needs more gas than its estimate.
contract HookReadGasTest is FlowHookBase {
    address internal constant SOLVER = address(0x5017);

    function _cool() internal {
        vm.cool(address(liquidityHook));
        vm.cool(address(core));
        vm.cool(address(clearing));
        vm.cool(address(vault1));
        vm.cool(address(vault2));
        vm.cool(address(coin0));
        vm.cool(address(coin1));
    }

    function _readGas() internal returns (uint256) {
        _cool();
        liquidityHook.read();
        return vm.lastCallGas().gasTotalUsed;
    }

    /// @dev A flow filled by a public swap in this block, ready to resume with its Intent signature.
    function _filledFlow() internal returns (PairClearinghouse.Intent memory a, bytes memory sig) {
        _activateBoth();
        _next(1);
        a = intent(true, true, 1 ether, 1990e6);
        (uint256 price,,) = liquidityHook.read();
        a.minPriceWad = price * 999 / 1000;
        a.maxPriceWad = price * 1001 / 1000 + 1;
        a.validAfter = uint64(vm.getBlockTimestamp());
        a.deadline = uint64(vm.getBlockTimestamp() + 600);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        sig = sign(a, MANAGER_KEY_1);
        _next(1);
        _swapExact(false, int256(0.4 ether));
        (,, uint48 markBlock,) = liquidityHook.mark();
        assertEq(markBlock, vm.getBlockNumber(), "the fill marked this block");
    }

    function _settleGas(PairClearinghouse.Intent memory a, bytes memory sig) internal returns (uint256) {
        _cool();
        vm.prank(SOLVER);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(1994e6, 0));
        return vm.lastCallGas().gasTotalUsed;
    }

    function test_readCostsMoreInABlockTheHookHasNotMarked() public {
        (PairClearinghouse.Intent memory a, bytes memory sig) = _filledFlow();
        coin1.mint(SOLVER, 10_000e6);
        vm.prank(SOLVER);
        coin1.approve(address(clearing), type(uint256).max);
        uint256 snap = vm.snapshotState();
        uint256 readMarked = _readGas();
        uint256 settleMarked = _settleGas(a, sig);
        vm.revertToState(snap);
        _next(1);
        uint256 readUnmarked = _readGas();
        uint256 settleUnmarked = _settleGas(a, sig);
        emit log_named_uint("read() in the mark's block", readMarked);
        emit log_named_uint("read() one block later", readUnmarked);
        emit log_named_uint("executeSingle in the mark's block", settleMarked);
        emit log_named_uint("executeSingle one block later", settleUnmarked);
        assertGt(readUnmarked, readMarked, "the unmarked branch reads the pool");
        assertGt(settleUnmarked, settleMarked, "so the settlement costs more one block later");
        // The tooling sends at estimate x 1.2; the branch difference is far inside that.
        assertLt((settleUnmarked - settleMarked) * 5, settleMarked, "a 20% margin covers the branch");
    }
}
