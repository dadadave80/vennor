// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {OpenedAtBase} from "test/refute/Round4Opening.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {console2} from "forge-std/console2.sol";
import {Pool} from "v4-core/src/libraries/Pool.sol";

/// @dev Fresh round 4 review on the round 4 fixture (hook-referenced, fee 0.30%, cap 29 ticks,
/// each vault 20 token0 + 40,000 token1 at the creation price).
contract Review4OpeningTest is OpenedAtBase {
    /// R4-1 tier (a), open. Amendment 4.1 says a FlowIntent signed before the opening can never
    /// rest at the frozen creation price. The rule only compares validAfter with openedAt, so a
    /// FlowIntent signed before the opening whose validAfter lies after the opening second passes.
    /// With no swap since the 1-wei latch, the reference is still the creation price; the order
    /// rests there and the first arbitrage to a +900 tick market fills it at that price, costing
    /// vault1 2,100 ppm more than the same arbitrage with no flow.
    function test_statedLimit_R4_aFlowIntentSignedBeforeTheOpeningWithALaterValidAfterRestsAtTheCreationPrice() public {
        _activateBoth();
        _next(61);
        uint64 signedAt = uint64(vm.getBlockTimestamp());
        // Signed while the pool is closed, scheduled two minutes ahead, band around the creation price.
        PairClearinghouse.Intent memory a = _flowIntent(signedAt + 120);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        assertEq(liquidityHook.openedAt(), 0, "signed while closed");

        _next(5);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        assertGt(opened, signedAt, "the opening came after the signature");
        _next(120);
        assertGt(a.validAfter, opened, "validAfter is past the opening second");

        int24 market = currentTick + 900;
        uint256 marketPrice = _priceAt(market);
        int256 before1 = _valueAt(vault1, marketPrice);

        uint256 snap = vm.snapshotState();
        _arbTo(market);
        int256 noFlow = _valueAt(vault1, marketPrice) - before1;
        vm.revertToState(snap);

        (uint256 refPrice, int24 refTick,) = liquidityHook.read();
        assertEq(refTick, currentTick, "the reference is still the creation tick");
        clearing.openFlow(a, sig);
        assertTrue(_flowOpen(), "a pre-opening FlowIntent rests after the opening");
        (,,,, uint256 flowPrice,) = vault1.flow();
        assertEq(flowPrice, refPrice, "rested at the creation price");
        _arbTo(market);
        int256 withFlow = _valueAt(vault1, marketPrice) - before1;

        _log("vault1 change at market, no flow (ppm)", _bps(noFlow, before1));
        _log("vault1 change at market, with flow (ppm)", _bps(withFlow, before1));
        _log("extra loss from the flow (ppm of vault1)", _bps(withFlow - noFlow, before1));
        assertLt(withFlow, noFlow, "the resting order loses to the arbitrage");
        assertEq(_bps(withFlow - noFlow, before1), -2100, "measured extra loss, ppm of vault1");
    }

    /// Control: the same pre-opening signature with validAfter at or before the opening is refused.
    function test_Review4_control_aPreOpeningValidAfterIsRefused() public {
        _activateBoth();
        _next(61);
        PairClearinghouse.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()));
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        _next(5);
        _latch();
        _next(120);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, sig);
    }

    /// Several blocks in the opening second: a later block with the same timestamp cannot open a flow.
    function test_Review4_aLaterBlockInTheOpeningSecondCannotOpenAFlow() public {
        _activateBoth();
        _next(61);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        vm.roll(vm.getBlockNumber() + 1);
        assertEq(vm.getBlockTimestamp(), opened);
        PairClearinghouse.Intent memory atOpening = _flowIntent(opened);
        bytes memory sig0 = signFlow(atOpening, MANAGER_KEY_1);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(atOpening, sig0);
        PairClearinghouse.Intent memory after1 = _flowIntent(opened + 1);
        bytes memory sig1 = signFlow(after1, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.openFlow(after1, sig1);
    }

    /// openedAt through a whole flow lifecycle and both vaults closing: never changes, never zero.
    function test_Review4_openedAtSurvivesFlowFillCloseAndBothVaultsClosing() public {
        _activateBoth();
        _next(61);
        _latch();
        uint48 opened = liquidityHook.openedAt();
        _next(1);
        PairClearinghouse.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()));
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        _small(false);
        assertEq(liquidityHook.openedAt(), opened, "after a fill");
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        assertEq(liquidityHook.openedAt(), opened, "after closeFlow");
        _exitAll(vault1, investor1);
        _exitAll(vault2, investor2);
        assertEq(uint8(vault1.phase()), 2, "closed");
        assertEq(liquidityHook.openedAt(), opened, "after both vaults closed");
        (,,, bool open) = liquidityHook.mark();
        assertTrue(open, "trading stays open");
    }

    /// Expiry, consent and pause: at the expiry second openable holds; one second later it is
    /// false whatever the consent, and approveOpen reverts MandateExpired, revocation included.
    function test_Review4_expiryConsentPauseOrdering() public {
        vm.warp(policy.expiry - 10);
        _consent(true, policy.expiry + 3000);
        vault1.activate(1);
        vm.warp(policy.expiry);
        assertTrue(vault1.openable(), "openable at the expiry second");
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        assertFalse(vault1.openable(), "paused");
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(false);
        vm.warp(policy.expiry + 1);
        assertFalse(vault1.openable(), "consent live but mandate expired");
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(0);
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        _exitAll(vault1, investor1);
    }

    /// Gas of a stranger's first swap in a later block after the opening (no order resting).
    function test_Review4_gasStrangerSwapLaterBlock() public {
        _activateBoth();
        _next(61);
        _latch();
        _next(12);
        vm.prank(ARB);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(true, -0.01 ether, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("stranger first swap of a later block, gas", g);
        vm.prank(ARB);
        g = gasleft();
        router.swap(pool, SwapParams(false, -int256(20e6), TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("stranger second swap same block, gas", g);
    }

    /// Gas of the swap that opens trading.
    function test_Review4_gasOpeningSwap() public {
        _activateBoth();
        _next(61);
        vm.prank(ARB);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("opening swap, gas", g);
    }

    /// R4-1 tier (b), open. The same loss with a FlowIntent signed after the opening
    /// (validAfter = openedAt + 1), while spot has not moved since the latch. The rule does not
    /// reach this case; the signed band is the only protection.
    function test_statedLimit_R4_aFlowIntentSignedAfterTheOpeningAtUnmovedSpotLosesTheSame() public {
        _activateBoth();
        _next(61);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        _next(1);
        PairClearinghouse.Intent memory a = _flowIntent(opened + 1);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        int24 market = currentTick + 900;
        uint256 marketPrice = _priceAt(market);
        int256 before1 = _valueAt(vault1, marketPrice);
        uint256 snap = vm.snapshotState();
        _arbTo(market);
        int256 noFlow = _valueAt(vault1, marketPrice) - before1;
        vm.revertToState(snap);
        clearing.openFlow(a, sig);
        _arbTo(market);
        int256 withFlow = _valueAt(vault1, marketPrice) - before1;
        _log("signed after: extra loss from the flow (ppm of vault1)", _bps(withFlow - noFlow, before1));
        assertLt(withFlow, noFlow);
        assertEq(_bps(withFlow - noFlow, before1), -2100, "measured extra loss, ppm of vault1");
    }

    /// R4-1, open. Who holds a pre-opening signature with a later validAfter: a submission before
    /// validAfter reverts IntentNotLive, spends nothing, and the same calldata opens the flow later
    /// from a third address.
    function test_statedLimit_R4_anEarlySubmissionLeavesTheSignatureReplayable() public {
        _activateBoth();
        _next(61);
        PairClearinghouse.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()) + 120);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.openFlow(a, sig);
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce), "nonce unspent");
        _next(5);
        _latch();
        _next(120);
        vm.prank(address(0xBEEF));
        clearing.openFlow(a, sig);
        assertTrue(_flowOpen(), "a third party replays it after the opening");
    }

    /// The only write of openedAt = 0 is beforeInitialize; a second initialize reverts in the
    /// PoolManager and leaves openedAt as it was.
    function test_Review4_reinitializeCannotResetOpenedAt() public {
        _activateBoth();
        _next(61);
        _latch();
        uint48 opened = liquidityHook.openedAt();
        _next(10);
        vm.expectRevert(Pool.PoolAlreadyInitialized.selector);
        core.initialize(pool, initialSqrtPrice);
        assertEq(liquidityHook.openedAt(), opened);
    }

    function _flowResting() internal {
        _activateBoth();
        _next(61);
        _latch();
        _next(1);
        PairClearinghouse.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()));
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        _next(1);
    }

    function _expectNoProtocolCall() internal {
        vm.expectCall(address(vault1), bytes(""), 0);
        vm.expectCall(address(vault2), bytes(""), 0);
        vm.expectCall(address(clearing), bytes(""), 0);
    }

    /// After the opening, a stranger's first swap of a block (not filling) calls no vault and no
    /// clearinghouse.
    function test_Review4_strangerFirstSwapOfABlockCallsNoVault() public {
        _flowResting();
        _expectNoProtocolCall();
        _small(true);
    }

    /// A stranger's swap that fills the resting order calls no vault and no clearinghouse.
    function test_Review4_strangerFillingSwapCallsNoVault() public {
        _flowResting();
        uint256 c1 = core.balanceOf(address(vault1), uint160(address(coin1)));
        _expectNoProtocolCall();
        _small(false);
        assertGt(core.balanceOf(address(vault1), uint160(address(coin1))), c1, "the swap filled the order");
    }

    /// Re-opening under the rule: a filled flow is closed, and a second flow then opens with a
    /// fresh FlowIntent valid from a later second.
    function test_Review4_closeThenReopenUnderTheRule() public {
        _activateBoth();
        _next(61);
        _latch();
        _next(1);
        PairClearinghouse.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()));
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        _small(false);
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        assertFalse(_flowOpen());
        _next(61);
        PairClearinghouse.Intent memory b = _flowIntent(uint64(vm.getBlockTimestamp()));
        b.nonce = a.nonce + 1;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        assertTrue(_flowOpen(), "a second flow opens");
    }
}
