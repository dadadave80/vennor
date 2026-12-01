// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {VennorHandler} from "test/invariant/VennorHandler.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";

contract VennorInvariantTest is Test {
    using StateLibrary for IPoolManager;

    VennorHandler private handler;

    function setUp() public {
        handler = new VennorHandler();
        handler.setUp();
        bytes4[] memory actions = new bytes4[](17);
        actions[0] = handler.activate.selector;
        actions[1] = handler.swap.selector;
        actions[2] = handler.paired.selector;
        actions[3] = handler.single.selector;
        actions[4] = handler.donate.selector;
        actions[5] = handler.transferShares.selector;
        actions[6] = handler.cancel.selector;
        actions[7] = handler.replay.selector;
        actions[8] = handler.partialExit.selector;
        actions[9] = handler.finalExit.selector;
        actions[10] = handler.openFlow.selector;
        actions[11] = handler.flowSwap.selector;
        actions[12] = handler.settleFlowSingle.selector;
        actions[13] = handler.settleFlowPair.selector;
        actions[14] = handler.closeFlow.selector;
        actions[15] = handler.exitWithFlow.selector;
        actions[16] = handler.pause.selector;
        targetSelector(FuzzSelector(address(handler), actions));
        targetContract(address(handler));
    }

    function invariant_separateEntitlementsBudgetNoncesPositionsAndSessions() public {
        handler.assertState();
        handler.probeExits();
    }

    function test_feesManagementAndExitsWithIndependentPeer() public {
        handler.activate(0);
        handler.activate(1);
        StrategyVault a = handler.getVault(0);
        StrategyVault b = handler.getVault(1);
        handler.swap(0);
        (uint256 inside0,) = IPoolManager(a.poolManager())
            .getFeeGrowthInside(PoolId.wrap(a.poolId()), a.position().lower, a.position().upper);
        assertGt(inside0, 0, "swap must accrue real token0 fees");
        handler.paired(0);
        handler.assertState();
        handler.single(0);
        handler.single(1);
        handler.donate(0);
        handler.transferShares(0);
        handler.cancel(0);
        handler.replay(0);
        _flowRoute();
        handler.partialExit(0);
        handler.finalExit(0);
        vm.expectRevert(StrategyVault.InvalidState.selector);
        a.activate(1);
        vm.expectRevert(StrategyVault.SubscriptionClosed.selector);
        a.deposit(1, 1, 1, address(this));
        uint256 peerEpoch = b.positionEpoch();
        handler.single(1);
        assertEq(b.positionEpoch(), peerEpoch + 1);
        assertEq(uint8(a.phase()), uint8(VennorTypes.Phase.Closed));
        assertEq(a.totalSupply(), 0);
        assertEq(a.remainingBudgetQuote(), 0);
        for (uint256 i; i < 17; ++i) assertGt(handler.successes(i), 0, "action must complete");
        handler.assertState();
        handler.probeExits();
    }

    /// @dev Every flow action completes on vault 0, and on both vaults for the pair resume.
    function _flowRoute() private {
        handler.openFlow(0);
        handler.flowSwap(0);
        assertEq(handler.successes(11), 1, "a public swap fills the open order");
        handler.settleFlowSingle(0);
        handler.replay(1024);
        handler.replay(512);
        // Vault 0 sells token0 and fills partly; vault 1 sells token1; the pair crosses what is left at the reference.
        handler.openFlow(0);
        handler.openFlow(3);
        uint256 fills = handler.successes(11);
        handler.flowSwap(0);
        assertEq(handler.successes(11), fills + 1, "a public swap fills vault 0's order");
        handler.settleFlowPair(0);
        handler.assertState();
        handler.openFlow(2);
        handler.pause(0);
        fills = handler.successes(11);
        handler.flowSwap(0);
        assertEq(handler.successes(11), fills, "a paused flow does not fill");
        handler.pause(0);
        handler.closeFlow(0);
        handler.openFlow(0);
        handler.flowSwap(0);
        handler.closeFlow(2);
        handler.openFlow(0);
        // Push the spot 60 ticks below the reference and back: on the way back the order's limit refuses the fill.
        fills = handler.successes(11);
        handler.flowSwap(29 << 16 | 3 << 14);
        assertEq(handler.successes(11), fills, "the order's limit refuses a fill 60 ticks below the reference");
        handler.exitWithFlow(0);
        handler.assertState();
        handler.probeExits();
    }

    function test_repeatedSmallCostsResistRefillThenScaleWithShares() public {
        handler.activate(0);
        StrategyVault a = handler.getVault(0);
        uint256 initial = a.remainingBudgetQuote();
        for (uint256 i; i < 8; ++i) {
            uint256 before = a.remainingBudgetQuote();
            handler.single(i << 1);
            assertLt(a.remainingBudgetQuote(), before);
            uint256 charged = a.remainingBudgetQuote();
            handler.donate(i << 1);
            handler.transferShares(i << 1);
            assertEq(a.remainingBudgetQuote(), charged);
            handler.assertState();
        }
        assertEq(handler.successes(3), 8);
        uint256 budget = a.remainingBudgetQuote();
        uint256 supply = a.totalSupply();
        handler.partialExit(0);
        assertEq(a.remainingBudgetQuote(), budget * a.totalSupply() / supply);
        assertLt(a.remainingBudgetQuote(), initial);
        handler.assertState();
    }

    function afterInvariant() public {
        if (!vm.envOr("VENNOR_INVARIANT_EVIDENCE", false)) return;
        uint256 depth = vm.envOr("FOUNDRY_INVARIANT_DEPTH", uint256(32));
        require(depth != 0 && depth <= 32, "evidence window supports 1..32 actions");
        uint256 history = handler.recentActions();
        uint256[17] memory attempts;
        uint256[17] memory successes;
        for (uint256 i; i < depth; ++i) {
            uint8 record = uint8(history);
            uint256 action = (record & 0x7f) - 1;
            ++attempts[action];
            if (record & 0x80 != 0) ++successes[action];
            history >>= 8;
        }
        vm.writeLine(
            "evidence/invariant-histories.jsonl",
            string.concat('{"attempts":', arrayJSON(attempts), ',"successes":', arrayJSON(successes), "}")
        );
    }

    function arrayJSON(uint256[17] memory counts) private pure returns (string memory result) {
        result = string.concat("[", vm.toString(counts[0]));
        for (uint256 i = 1; i < counts.length; ++i) result = string.concat(result, ",", vm.toString(counts[i]));
        return string.concat(result, "]");
    }
}
