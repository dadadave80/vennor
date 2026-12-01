// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook} from "src/VennorHook.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev Amendment 4.1 on OpeningFixture (fee 0.30%; hook-referenced at cap 29, or an external
/// oracle at 600). Both vaults consent and activate at depositClose; 61 seconds later a 1-wei swap
/// opens trading without moving the price.
abstract contract OpenedAtBase is OpeningFixture {
    function _latch() public {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function _next(uint256 secs) internal {
        vm.warp(vm.getBlockTimestamp() + secs);
        vm.roll(vm.getBlockNumber() + 1);
        if (!_selfReferenced()) refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
    }

    function _activateBoth() internal {
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        vault2.activate(1);
    }

    /// @dev vault1 sells 1 token0 at the reference, band +-0.1%, valid from `validAfter` for 10 minutes.
    function _flowIntent(uint64 validAfter) internal view returns (VennorTypes.Intent memory a) {
        uint256 p0;
        if (_selfReferenced()) (p0,,) = liquidityHook.read();
        else (p0,,) = refFeed.read();
        a = intent(true, true, 1 ether, FullMath.mulDivRoundingUp(1 ether, p0, 1e18));
        a.minPriceWad = p0 * 999 / 1000;
        a.maxPriceWad = p0 * 1001 / 1000;
        a.validAfter = validAfter;
        a.deadline = validAfter + 600;
    }

    function _flowOpen() internal view returns (bool open) {
        (open,,,,,) = vault1.flow();
    }
}

contract Round4OpenedAtHookReferencedTest is OpenedAtBase {
    /// openedAt is zero until the swap that opens trading, is that swap's second, and is never
    /// changed by later swaps in the same block, in later blocks or later seconds, or by an exit.
    function test_openedAtIsSetOnceByTheOpeningSwap() public {
        _activateBoth();
        _next(61);
        assertEq(liquidityHook.openedAt(), 0, "zero while closed");
        uint48 opened = uint48(vm.getBlockTimestamp());
        _latch();
        assertTrue(_isOpen());
        assertEq(liquidityHook.openedAt(), opened, "the opening swap's second");
        _small(true);
        assertEq(liquidityHook.openedAt(), opened, "a later swap in the opening block");
        _next(1);
        _small(false);
        assertEq(liquidityHook.openedAt(), opened, "a swap one second later");
        _next(3600);
        _small(true);
        _small(false);
        assertEq(liquidityHook.openedAt(), opened, "swaps an hour later");
        _exitAll(vault1, investor1);
        _next(1 days);
        _small(true);
        assertEq(liquidityHook.openedAt(), opened, "after an exit and a day");
    }

    /// The mark keeps its four public values; openedAt shares its storage slot.
    function test_markStillReadsItsFourValues() public {
        _activateBoth();
        _next(61);
        _latch();
        (int24 tick, uint48 observedAt, uint48 blockNumber, bool open) = liquidityHook.mark();
        assertEq(tick, currentTick);
        assertEq(observedAt, vm.getBlockTimestamp());
        assertEq(blockNumber, vm.getBlockNumber());
        assertTrue(open);
    }

    /// A FlowIntent whose validAfter is the opening second reverts PoolNotOpen, in the opening
    /// block and in any later one.
    function test_aFlowIntentValidAtTheOpeningSecondReverts() public {
        _activateBoth();
        _next(61);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        VennorTypes.Intent memory a = _flowIntent(opened);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, sig);
        _next(10);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, sig);
        assertFalse(clearing.nonceUsed(address(vault1), a.nonce));
        assertFalse(_flowOpen());
    }

    /// validAfter = openedAt + 1: not live in the opening second, and it opens the flow in the next.
    function test_aFlowIntentValidAfterTheOpeningOpensInALaterSecond() public {
        _activateBoth();
        _next(61);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        VennorTypes.Intent memory a = _flowIntent(opened + 1);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.openFlow(a, sig);
        _next(1);
        assertEq(vm.getBlockTimestamp(), opened + 1);
        bytes32 id = clearing.openFlow(a, sig);
        assertEq(id, clearing.hashFlowIntent(a));
        assertTrue(_flowOpen());
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
    }
}

/// @dev The same openings on an external-oracle pair: the hook records openedAt, but openFlow
/// does not read it, because the pair's reference is the oracle.
contract Round4OpenedAtExternalTest is OpenedAtBase {
    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }

    /// A FlowIntent signed before the opening, and one valid from the opening second, both open.
    function test_anExternalOraclePairIgnoresOpenedAt() public {
        _activateBoth();
        _next(61);
        VennorTypes.Intent memory early = _flowIntent(uint64(vm.getBlockTimestamp()));
        bytes memory earlySig = signFlow(early, MANAGER_KEY_1);
        _next(5);
        _latch();
        uint64 opened = liquidityHook.openedAt();
        assertEq(opened, vm.getBlockTimestamp(), "the hook records the opening on this pair too");
        assertLt(early.validAfter, opened);

        uint256 snap = vm.snapshotState();
        clearing.openFlow(early, earlySig);
        assertTrue(_flowOpen(), "signed before the opening, opened after it");
        vm.revertToState(snap);

        VennorTypes.Intent memory atOpening = _flowIntent(opened);
        clearing.openFlow(atOpening, signFlow(atOpening, MANAGER_KEY_1));
        assertTrue(_flowOpen(), "valid from the opening second, opened in it");
    }
}
