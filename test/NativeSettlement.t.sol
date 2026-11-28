// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {NativeFixture} from "./helpers/NativeFixture.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";
import {StrategyVault} from "../src/StrategyVault.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {VennorHook} from "../src/VennorHook.sol";

contract UnauthorizedLiquidityRouter is IUnlockCallback {
    IPoolManager private immutable manager;
    constructor(IPoolManager p) { manager = p; }
    function attempt(PoolKey memory p, ModifyLiquidityParams memory params, bytes memory copiedData) external {
        manager.unlock(abi.encode(p, params, copiedData));
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (PoolKey memory p, ModifyLiquidityParams memory params, bytes memory copiedData) =
            abi.decode(data, (PoolKey, ModifyLiquidityParams, bytes));
        manager.modifyLiquidity(p, params, copiedData);
        return "";
    }
}

contract NativeSettlementTest is NativeFixture {
    using PoolIdLibrary for *;
    using StateLibrary for IPoolManager;

    function nativeLiquidity(address owner, int24 lower, int24 upper) private view returns (uint128 amount) {
        (amount,,) = IPoolManager(address(core)).getPositionInfo(pool.toId(), owner, lower, upper, bytes32(0));
    }

    function testCrossedTransitionChangesActualNativePositions() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        VennorTypes.Position memory oldA = vault1.position();
        VennorTypes.Position memory oldB = vault2.position();
        assertGt(nativeLiquidity(address(vault1), oldA.lower, oldA.upper), 0);
        executePair(a, b, crossedFill());
        assertEq(nativeLiquidity(address(vault1), oldA.lower, oldA.upper), 0);
        assertEq(nativeLiquidity(address(vault2), oldB.lower, oldB.upper), 0);
        VennorTypes.Position memory newA = vault1.position();
        VennorTypes.Position memory newB = vault2.position();
        assertEq(newA.lower, a.lower);
        assertEq(newB.upper, b.upper);
        assertGt(nativeLiquidity(address(vault1), newA.lower, newA.upper), 0);
        assertGt(nativeLiquidity(address(vault2), newB.lower, newB.upper), 0);
        assertTrue(clearing.nonceUsed(address(vault1), 1));
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertGe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 1_200_010);
        assertLe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 1_200_000);
        assertGe(vault2.remainingBudgetQuote(), policy.sessionBudgetQuote - 10);
    }

    function testReplayRejected() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        clearing.execute(a, b, sa, sb, crossedFill());
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testExpiredIntentRejected() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.warp(a.deadline + 1);
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testWrongSignerRejected() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_2);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testSignedFieldCannotBeChanged() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        a.minBuyAmount = 1;
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testCrossChainReplayRejected() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testCuratorCanCancelIntent() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        vm.prank(vm.addr(MANAGER_KEY_1));
        clearing.cancelNonce(address(vault1), a.nonce);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    mapping(address account => mapping(bytes32 slot => bool checked)) private rollbackSlotChecked;

    // Inspect first writes to cover private session and callback storage without hard-coded slot indices.
    function assertRevertedStorage(Vm.AccountAccess[] memory trace) private {
        uint256 slots;
        for (uint256 i; i < trace.length; ++i) {
            Vm.StorageAccess[] memory accesses = trace[i].storageAccesses;
            for (uint256 j; j < accesses.length; ++j) {
                Vm.StorageAccess memory item = accesses[j];
                if (!item.isWrite || rollbackSlotChecked[item.account][item.slot]) continue;
                assertEq(vm.load(item.account, item.slot), item.previousValue, "storage rollback");
                rollbackSlotChecked[item.account][item.slot] = true;
                ++slots;
            }
        }
        assertGt(slots, 0, "expected writes before late rejection");
    }

    function pairBalanceState() private view returns (bytes32) {
        return keccak256(abi.encode(
            coin0.balanceOf(address(this)), coin1.balanceOf(address(this)),
            coin0.allowance(address(this), address(clearing)), coin1.allowance(address(this), address(clearing)),
            coin0.balanceOf(address(core)), coin1.balanceOf(address(core)),
            coin0.balanceOf(address(clearing)), coin1.balanceOf(address(clearing))
        ));
    }

    function assertPairedRollback(
        PairClearinghouse.Intent memory a,
        PairClearinghouse.Intent memory b,
        PairClearinghouse.FillPlan memory plan,
        bytes4 reason
    ) private {
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        bytes32 openingA = snapshot(vault1, investor1, a.nonce);
        bytes32 openingB = snapshot(vault2, investor2, b.nonce);
        bytes32 balances = pairBalanceState();
        assertEq(nativeLiquidity(a.vault, a.lower, a.upper), 0);
        assertEq(nativeLiquidity(b.vault, b.lower, b.upper), 0);
        vm.startStateDiffRecording();
        vm.expectRevert(reason, address(vault2));
        clearing.execute(a, b, sa, sb, plan);
        assertRevertedStorage(vm.stopAndReturnStateDiff());
        assertEq(snapshot(vault1, investor1, a.nonce), openingA, "vault A rollback");
        assertEq(snapshot(vault2, investor2, b.nonce), openingB, "vault B rollback");
        assertEq(pairBalanceState(), balances, "solver allowance and transfer rollback");
        assertEq(nativeLiquidity(a.vault, a.lower, a.upper), 0);
        assertEq(nativeLiquidity(b.vault, b.lower, b.upper), 0);
    }

    function testLateFailureRollsBackBothPositionsAndTransfers() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        PairClearinghouse.FillPlan memory plan = crossedFill();
        coin1.approve(address(clearing), plan.residualBuyA);
        uint128 validMinimum = b.minLiquidity;
        b.minLiquidity = type(uint128).max;
        assertPairedRollback(a, b, plan, StrategyVault.MinimumNotMet.selector);

        b.minLiquidity = validMinimum;
        executePair(a, b, plan);
        assertEq(coin1.allowance(address(this), address(clearing)), 0);
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
    }

    function testLateCostFailureRollsBackFinishedPeerAndBothAllowances() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        // Independent residuals spend both finite allowances before A finishes and B checks its cap.
        PairClearinghouse.FillPlan memory plan = PairClearinghouse.FillPlan(false, 1994e6, 0.7976 ether, 0, 2e6);
        b.maxActionCostQuote = 6e6;
        coin0.approve(address(clearing), plan.residualBuyB);
        coin1.approve(address(clearing), plan.residualBuyA);
        assertPairedRollback(a, b, plan, StrategyVault.CostLimitExceeded.selector);

        // A lower solver fee fits B's signed cap. The same intents and approvals now settle.
        plan.feeBQuote = 0;
        executePair(a, b, plan);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
        assertLt(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote);
        assertLt(vault2.remainingBudgetQuote(), policy.sessionBudgetQuote);
        assertEq(coin0.allowance(address(this), address(clearing)), 0);
        assertEq(coin1.allowance(address(this), address(clearing)), 0);
    }

    function testAggregateProfitCannotSubsidizeOneVaultsExcessLoss() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1900e6);
        PairClearinghouse.Intent memory b = intent(false, false, 2000e6, 0.99 ether);
        a.maxActionCostQuote = 1e6;
        // A loses 2 USDC; B gains 4 USDC. Aggregate +2 still must revert.
        PairClearinghouse.FillPlan memory f = PairClearinghouse.FillPlan(false, 1998e6, 1.002 ether, 0, 0);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(StrategyVault.CostLimitExceeded.selector);
        clearing.execute(a, b, sa, sb, f);
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce));
    }

    function testPartialExitInvalidatesSignedStateAndScalesBudget() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.prank(investor1);
        vault1.exit(0.5 ether, investor1, 0, 0);
        assertEq(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote / 2);
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        vm.expectRevert(StrategyVault.StaleEpoch.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce));
    }

    function testInKindExitWorksWithPausedManagementAndStaleOracle() public {
        vm.prank(vm.addr(MANAGER_KEY_1));
        vault1.setManagementPaused(true);
        vm.warp(block.timestamp + 8 days);
        vm.prank(investor1);
        (uint256 amount0, uint256 amount1) = vault1.exit(1 ether, investor1, 1, 1);
        assertGt(amount0, 0);
        assertGt(amount1, 0);
        assertEq(vault1.totalSupply(), 0);
        assertEq(uint256(vault1.phase()), uint256(VennorTypes.Phase.Closed));
        assertEq(vault1.position().liquidity, 0);
        assertGt(vault2.position().liquidity, 0);
    }

    function testSameDirectionNeedsNoMatch() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = intent(false, true, 0.5 ether, 995e6);
        executePair(a, b, PairClearinghouse.FillPlan(true, 1994e6, 997e6, 0, 0));
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
        assertTrue(clearing.nonceUsed(address(vault2), b.nonce));
    }

    function testFullCrossRequiresNoSolverInventory() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 2000e6);
        PairClearinghouse.Intent memory b = intent(false, false, 2000e6, 1 ether);
        coin0.approve(address(clearing), 0);
        coin1.approve(address(clearing), 0);
        executePair(a, b, PairClearinghouse.FillPlan(true, 0, 0, 0, 0));
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
    }

    function testMinOutputEnforcedIndependently() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.minBuyAmount = 2000e6;
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
    }

    function testSolverFeeMustBeSignedAndCharged() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        PairClearinghouse.FillPlan memory f = crossedFill();
        f.feeAQuote = 1e6;
        executePair(a, b, f);
        assertLe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 2_200_000);
    }

    function testZeroTradeRangeChangeExecutesWithoutInventoryFill() public {
        PairClearinghouse.Intent memory a = intent(true, true, 0, 0);
        PairClearinghouse.Intent memory b = intent(false, false, 0, 0);
        executePair(a, b, PairClearinghouse.FillPlan(true, 0, 0, 0, 0));
        assertGt(vault1.position().liquidity, 0);
        assertGt(vault2.position().liquidity, 0);
    }

    function testEachVaultReconcilesBothTokensIndependently() public {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        (uint256 b0, uint256 b1) = vault2.totalAssets();
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        executePair(a, b, crossedFill());
        (uint256 aa0, uint256 aa1) = vault1.totalAssets();
        (uint256 bb0, uint256 bb1) = vault2.totalAssets();
        // Only native position floor/ceil dust may differ from exact transfers.
        assertLe(a0 - 1 ether - aa0, 2);
        assertLe(a1 + 1998_800_000 - aa1, 2);
        assertLe(b0 + 0.8 ether - bb0, 2);
        assertLe(b1 - 1600e6 - bb1, 2);
        assertFalse(vault1.hookContext().armed);
        assertFalse(vault2.hookContext().armed);
        (uint256 cachedQuote,,) = vault1.sessionReference();
        assertEq(cachedQuote, 0);
    }

    function testReverseDirectionAssignsResidualToCorrectVault() public {
        PairClearinghouse.Intent memory a = intent(true, false, 1600e6, 0.79 ether);
        PairClearinghouse.Intent memory b = intent(false, true, 1 ether, 1990e6);
        executePair(a, b, PairClearinghouse.FillPlan(true, 0, 398_800_000, 0, 0));
        assertGe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 10);
        assertLe(vault2.remainingBudgetQuote(), policy.sessionBudgetQuote - 1_200_000);
    }

    function testFullCrossChargesExplicitFeesToTheirOwners() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 2000e6);
        PairClearinghouse.Intent memory b = intent(false, false, 2000e6, 1 ether);
        executePair(a, b, PairClearinghouse.FillPlan(true, 0, 0, 1e6, 2e6));
        assertLe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 1e6);
        assertGe(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote - 1e6 - 10);
        assertLe(vault2.remainingBudgetQuote(), policy.sessionBudgetQuote - 2e6);
        assertGe(vault2.remainingBudgetQuote(), policy.sessionBudgetQuote - 2e6 - 10);
    }

    function testInsufficientSolverAllowanceRevertsEntireBatch() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        coin1.approve(address(clearing), 0);
        vm.expectRevert(abi.encodeWithSignature("ERC20InsufficientAllowance(address,uint256,uint256)", address(clearing), 0, 398_800_000));
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce));
        assertEq(vault1.positionEpoch(), a.positionEpoch);
    }

    function testActualPoolManagerRejectsHookBypassWithCopiedData() public {
        UnauthorizedLiquidityRouter attacker = new UnauthorizedLiquidityRouter(core);
        bytes memory wrapped = abi.encodeWithSelector(CustomRevert.WrappedError.selector,
            address(liquidityHook), IHooks.beforeAddLiquidity.selector,
            abi.encodePacked(VennorHook.UnauthorizedVault.selector), abi.encodePacked(Hooks.HookCallFailed.selector));
        bytes memory copiedData = abi.encode(address(vault1), vault1.hookContext());
        vm.expectRevert(wrapped);
        attacker.attempt(pool, ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1, bytes32(0)),
            copiedData);
    }

    function testIdleLimitRejectsOtherwiseAuthorizedRange() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        // Valid width/center, but the range would leave too much quote idle.
        a.lower = center;
        a.upper = center + 2400;
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce));
        assertEq(vault1.positionEpoch(), a.positionEpoch);
    }
}
