// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {NativeFixture} from "./helpers/NativeFixture.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";
import {StrategyVault} from "../src/StrategyVault.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";

contract ChangedKindManager {
    function unlock(bytes calldata original) external returns (bytes memory) {
        bytes memory changed = original;
        changed[31] = bytes1(uint8(changed[31]) ^ 1);
        return IUnlockCallback(msg.sender).unlockCallback(changed);
    }
}

contract SingleSettlementTest is NativeFixture {
    using PoolIdLibrary for *;
    using StateLibrary for IPoolManager;

    function snapshot(StrategyVault v, address holder, uint256 nonce) private view returns (bytes32) {
        (uint256 total0, uint256 total1) = v.totalAssets();
        (uint256 price, int24 tick, uint64 updated) = v.sessionReference();
        (uint128 liquidity, uint256 growth0, uint256 growth1) = IPoolManager(address(core))
            .getPositionInfo(pool.toId(), address(v), v.position().lower, v.position().upper, bytes32(0));
        return keccak256(
            abi.encode(
                v.phase(),
                v.managementPaused(),
                v.positionEpoch(),
                v.lastRebalanceAt(),
                v.remainingBudgetQuote(),
                v.totalSupply(),
                v.balanceOf(holder),
                total0,
                total1,
                v.position(),
                liquidity,
                growth0,
                growth1,
                coin0.balanceOf(address(v)),
                coin1.balanceOf(address(v)),
                v.hookContext(),
                price,
                tick,
                updated,
                clearing.nonceUsed(address(v), nonce)
            )
        );
    }

    function fill(uint256 buy) private pure returns (PairClearinghouse.SingleFillPlan memory) {
        return PairClearinghouse.SingleFillPlan(buy, 0);
    }

    function test_singletonIntersectionRevertsOnReferenceDriftAndPreservesBothRequests() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.minPriceWad = QUOTE - 10;
        b.maxPriceWad = QUOTE + 10;
        bytes memory sigA = sign(a, MANAGER_KEY_1);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        bytes32 beforeA = snapshot(vault1, investor1, a.nonce);
        bytes32 beforeB = snapshot(vault2, investor2, b.nonce);
        refFeed.set(QUOTE + 1, currentTick, uint64(block.timestamp));
        vm.expectRevert(PairClearinghouse.PriceOutsideIntent.selector);
        clearing.execute(a, b, sigA, sigB, crossedFill());
        assertEq(snapshot(vault1, investor1, a.nonce), beforeA);
        assertEq(snapshot(vault2, investor2, b.nonce), beforeB);
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        clearing.execute(a, b, sigA, sigB, crossedFill());
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
    }

    function test_fullInputSingleCanSettleAtAnotherReferenceInsideSignedBand() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.minPriceWad = QUOTE - 10;
        a.maxPriceWad = QUOTE + 10;
        bytes memory signature = sign(a, MANAGER_KEY_1);
        refFeed.set(QUOTE + 1, currentTick, uint64(block.timestamp));
        clearing.executeSingle(a, signature, fill(1995e6));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
    }

    function test_singleAfterPeerClosedDoesNotTouchPeer() public {
        vm.prank(investor2);
        vault2.exit(1 ether, investor2, 0, 0);
        bytes32 peer = snapshot(vault2, investor2, 1);
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        uint256 solver0 = coin0.balanceOf(address(this));
        uint256 solver1 = coin1.balanceOf(address(this));
        vm.recordLogs();
        bytes32 id = clearing.executeSingle(a, sign(a, MANAGER_KEY_1), fill(1995e6));
        assertSingleReceipt(vm.getRecordedLogs(), id, a);
        assertEq(coin0.balanceOf(address(this)), solver0 + 1 ether);
        assertEq(coin1.balanceOf(address(this)), solver1 - 1995e6);
        assertEq(vault1.position().lower, a.lower);
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
        assertEq(snapshot(vault2, investor2, 1), peer);
    }

    function assertSingleReceipt(Vm.Log[] memory logs, bytes32 id, PairClearinghouse.Intent memory a) private view {
        uint256 legs;
        uint256 singles;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.emitter != address(clearing)) continue;
            assertEq(entry.topics[1], id);
            assertEq(entry.topics[2], bytes32(uint256(uint160(a.vault))));
            if (entry.topics[0] == PairClearinghouse.VaultSettled.selector) {
                (
                    uint256 nonce,
                    uint256 sold,
                    uint256 matchedSell,
                    uint256 matchedBuy,
                    uint256 residualSell,
                    uint256 residualBuy
                ) = abi.decode(entry.data, (uint256, uint256, uint256, uint256, uint256, uint256));
                assertEq(nonce, a.nonce);
                assertEq(sold, a.sellAmount);
                assertEq(matchedSell, 0);
                assertEq(matchedBuy, 0);
                assertEq(residualSell, sold);
                assertEq(residualBuy, 1995e6);
                ++legs;
            } else {
                assertEq(entry.topics[0], PairClearinghouse.SingleSettled.selector);
                assertEq(entry.topics[3], bytes32(uint256(uint160(address(this)))));
                assertEq(abi.decode(entry.data, (uint256)), QUOTE);
                ++singles;
            }
        }
        assertEq(legs, 1);
        assertEq(singles, 1);
    }

    function test_singleBWhileAPaused() public {
        vm.prank(vm.addr(MANAGER_KEY_1));
        vault1.setManagementPaused(true);
        bytes32 peer = snapshot(vault1, investor1, 1);
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        uint256 solver0 = coin0.balanceOf(address(this));
        uint256 solver1 = coin1.balanceOf(address(this));
        clearing.executeSingle(b, sign(b, MANAGER_KEY_2), PairClearinghouse.SingleFillPlan(0.8 ether, 1e6));
        assertEq(coin0.balanceOf(address(this)), solver0 - 0.8 ether);
        assertEq(coin1.balanceOf(address(this)), solver1 + 1601e6);
        assertTrue(clearing.nonceUsed(address(vault2), b.nonce));
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
        assertEq(snapshot(vault1, investor1, 1), peer);
    }

    function test_zeroTradeRecenter() public {
        PairClearinghouse.Intent memory a = intent(true, true, 0, 0);
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), fill(0));
        assertEq(vault1.position().lower, a.lower);
        assertGt(vault1.position().liquidity, 0);
    }

    function expectFailure(
        PairClearinghouse.Intent memory a,
        bytes memory sig,
        PairClearinghouse.SingleFillPlan memory plan,
        bytes memory reason
    ) private {
        bytes32 state = snapshot(vault1, investor1, a.nonce);
        bytes32 other = snapshot(vault2, investor2, a.nonce);
        uint256 solver0 = coin0.balanceOf(address(this));
        uint256 solver1 = coin1.balanceOf(address(this));
        uint256 allowance0 = coin0.allowance(address(this), address(clearing));
        uint256 allowance1 = coin1.allowance(address(this), address(clearing));
        vm.expectRevert(reason);
        clearing.executeSingle(a, sig, plan);
        assertEq(snapshot(vault1, investor1, a.nonce), state);
        assertEq(snapshot(vault2, investor2, a.nonce), other);
        assertEq(coin0.balanceOf(address(this)), solver0);
        assertEq(coin1.balanceOf(address(this)), solver1);
        assertEq(coin0.allowance(address(this), address(clearing)), allowance0);
        assertEq(coin1.allowance(address(this), address(clearing)), allowance1);
    }

    function test_wrongSignerDomainAndCancellation() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        bytes memory wrong = abi.encodeWithSelector(PairClearinghouse.InvalidSignature.selector);
        expectFailure(a, sign(a, MANAGER_KEY_2), fill(2000e6), wrong);
        vm.chainId(block.chainid + 1);
        expectFailure(a, sig, fill(2000e6), wrong);
        vm.prank(vault1.curator());
        clearing.cancelNonce(a.vault, a.nonce);
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(2000e6), abi.encodeWithSelector(PairClearinghouse.NonceAlreadyUsed.selector)
        );
    }

    function test_vaultAndPriceBounds() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.vault = address(this);
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(2000e6), abi.encodeWithSelector(PairClearinghouse.InvalidPair.selector)
        );
        a.vault = address(vault1);
        a.minPriceWad = QUOTE + 1;
        a.maxPriceWad = QUOTE + 2;
        expectFailure(
            a,
            sign(a, MANAGER_KEY_1),
            fill(2000e6),
            abi.encodeWithSelector(PairClearinghouse.PriceOutsideIntent.selector)
        );
    }

    function test_staleEpochAndReference() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        ++a.positionEpoch;
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(2000e6), abi.encodeWithSelector(StrategyVault.StaleEpoch.selector)
        );
        --a.positionEpoch;
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp - policy.oracleMaxAge - 1));
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(2000e6), abi.encodeWithSelector(StrategyVault.InvalidReference.selector)
        );
    }

    function test_partialExitInvalidatesSignedSingle() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.prank(investor1);
        vault1.exit(0.5 ether, investor1, 0, 0);
        expectFailure(a, sig, fill(1995e6), abi.encodeWithSelector(StrategyVault.StaleEpoch.selector));
    }

    function test_lateLiquidityFailureRollsBackSingle() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.minLiquidity = type(uint128).max;
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(1995e6), abi.encodeWithSelector(StrategyVault.MinimumNotMet.selector)
        );
    }

    function test_remainingBudgetBindsAfterPriorSingleAndRollsBackFiniteAllowance() public {
        PairClearinghouse.Intent memory first = intent(true, true, 0, 0);
        first.maxExplicitFeeQuote = 500e6;
        first.maxActionCostQuote = 501e6;
        clearing.executeSingle(first, sign(first, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(0, 500e6));
        assertLe(vault1.remainingBudgetQuote(), 500e6);

        vm.warp(block.timestamp + policy.minRebalanceInterval);
        PairClearinghouse.Intent memory next = intent(true, true, 1 ether, 2000e6);
        next.nonce = first.nonce + 1;
        next.maxActionCostQuote = 520e6;
        next.maxExplicitFeeQuote = 510e6;
        (uint256 base, uint256 quote) = vault1.totalAssets();
        uint256 policyCap = (base * QUOTE / 1e18 + quote) * policy.maxActionCostBps / 10_000;
        assertGt(policyCap, next.maxActionCostQuote);
        assertGt(next.maxActionCostQuote, next.maxExplicitFeeQuote + policy.roundingToleranceQuote);
        assertLt(vault1.remainingBudgetQuote(), next.maxExplicitFeeQuote);
        coin1.approve(address(clearing), 2000e6);
        expectFailure(
            next,
            sign(next, MANAGER_KEY_1),
            PairClearinghouse.SingleFillPlan(2000e6, 510e6),
            abi.encodeWithSelector(StrategyVault.CostLimitExceeded.selector)
        );

        // The same signed intent and allowance can settle when the quoted fee fits the remaining budget.
        clearing.executeSingle(next, sign(next, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(2000e6, 490e6));
        assertEq(coin1.allowance(address(this), address(clearing)), 0);
        assertLe(vault1.remainingBudgetQuote(), 10e6);
    }

    function test_fillAndCostLimits() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        expectFailure(a, sig, fill(1989e6), abi.encodeWithSelector(PairClearinghouse.MinimumOutput.selector));
        expectFailure(
            a,
            sig,
            PairClearinghouse.SingleFillPlan(2000e6, a.maxExplicitFeeQuote + 1),
            abi.encodeWithSelector(PairClearinghouse.ExcessFee.selector)
        );
        a.maxActionCostQuote = 1e6;
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(1995e6), abi.encodeWithSelector(StrategyVault.CostLimitExceeded.selector)
        );
        a = intent(true, true, 0, 0);
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(1), abi.encodeWithSelector(PairClearinghouse.InvalidFill.selector)
        );
    }

    function test_rangeAndAllowance() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        coin1.approve(address(clearing), 0);
        expectFailure(
            a,
            sign(a, MANAGER_KEY_1),
            fill(1995e6),
            abi.encodeWithSignature("ERC20InsufficientAllowance(address,uint256,uint256)", address(clearing), 0, 1995e6)
        );
        coin1.approve(address(clearing), type(uint256).max);
        ++a.lower;
        expectFailure(
            a, sign(a, MANAGER_KEY_1), fill(1995e6), abi.encodeWithSelector(StrategyVault.InvalidRange.selector)
        );
    }

    function test_singleThenPairReplayFails() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        clearing.executeSingle(a, sa, fill(1995e6));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(b.vault, b.nonce));
    }

    function test_pairThenSingleReplayFails() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sb = sign(b, MANAGER_KEY_2);
        executePair(a, b, crossedFill());
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(b, sb, fill(0.8 ether));
    }

    function test_modeSubstitutionRejectedInBothDirections() public {
        ChangedKindManager manager = new ChangedKindManager();
        vm.mockFunction(address(core), address(manager), abi.encodePacked(IPoolManager.unlock.selector));
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        expectFailure(a, sa, fill(1995e6), abi.encodeWithSelector(PairClearinghouse.Unauthorized.selector));
        vm.expectRevert(PairClearinghouse.Unauthorized.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(a.vault, a.nonce));
        assertFalse(clearing.nonceUsed(b.vault, b.nonce));
    }
}
