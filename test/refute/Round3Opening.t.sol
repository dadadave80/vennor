// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {VennorHook} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

/// @dev Spec 3.2, opening, on the hook-referenced pair with no consent given in setUp.
contract Round3OpeningTest is OpeningFixture {
    function _orderActive(uint256 i) internal view returns (bool active) {
        (active,,,) = liquidityHook.orders(i);
    }

    /// A registered vault cannot post an order until the first swap has opened trading.
    function test_postOrderRevertsPoolNotOpenUntilTradingOpens() public {
        uint64 deadline = uint64(policy.expiry);
        vm.prank(address(vault1));
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        liquidityHook.postOrder(true, 1, deadline);
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        vault2.activate(1);
        vm.prank(address(vault2));
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        liquidityHook.postOrder(false, 1, deadline);
        assertFalse(_isOpen(), "both vaults ready, but no swap yet");
        _small(true);
        assertTrue(_isOpen());
        vm.prank(address(vault1));
        liquidityHook.postOrder(true, 1, deadline);
        assertTrue(_orderActive(0));
    }

    event TradingOpened(bytes32 indexed poolId);

    /// Consent is a window of at most MAX_OPEN_CONSENT from now; zero revokes.
    function test_approveOpenIsBoundedByOneHour() public {
        assertEq(vault1.MAX_OPEN_CONSENT(), 1 hours);
        uint256 t = vm.getBlockTimestamp();
        _consent(true, t + 1 hours);
        assertEq(vault1.openConsentUntil(), t + 1 hours);
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.InvalidState.selector);
        vault1.approveOpen(uint48(t + 1 hours + 1));
        assertEq(vault1.openConsentUntil(), t + 1 hours, "a refused approval changes nothing");
        _consent(true, 0);
        assertEq(vault1.openConsentUntil(), 0);
        vm.warp(policy.depositClose);
        vm.expectRevert(StrategyVault.OpenNotApproved.selector);
        vault1.activate(1);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Active));
    }

    /// On the hook-referenced pair the first swap opens trading: the hook asks each vault whether it
    /// is openable, and each vault reads its reference back from the hook, inside that swap and
    /// before the hook writes the block's mark.
    function test_theFirstSwapOpensTradingThroughEachVaultsReference() public {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.roll(vm.getBlockNumber() + 1);
        (, uint48 markedAt, uint48 markedBlock,) = liquidityHook.mark();
        assertTrue(markedBlock != vm.getBlockNumber(), "no mark yet in this block");
        assertTrue(vault1.openable() && vault2.openable());
        vm.expectEmit(true, false, false, false, address(liquidityHook));
        emit TradingOpened(PoolId.unwrap(PoolIdLibrary.toId(pool)));
        vm.startStateDiffRecording();
        _small(true);
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        assertTrue(_isOpen());
        uint256[2] memory asked;
        uint256[2] memory readBack;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            if (a.kind != VmSafe.AccountAccessKind.StaticCall) continue;
            for (uint256 k; k < 2; ++k) {
                address v = address(_vault(k == 0));
                if (a.accessor == address(liquidityHook) && a.account == v) ++asked[k];
                if (a.accessor == v && a.account == address(liquidityHook)) ++readBack[k];
            }
        }
        assertGt(asked[0], 0);
        assertGt(asked[1], 0);
        assertGt(readBack[0], 0, "vault1 read the hook's reference during the opening swap");
        assertGt(readBack[1], 0, "vault2 read the hook's reference during the opening swap");
        (,, uint48 blockAfter,) = liquidityHook.mark();
        assertEq(blockAfter, vm.getBlockNumber());
        assertGe(vm.getBlockTimestamp(), markedAt);
    }
}

/// @dev Spec 3.2 on the external-oracle pair (maxSpotDeviation 600, oracleMaxAge 3600): the swap that
/// would open trading reverts PoolNotOpen, and nothing else, while an Active vault is not openable.
contract Round3OpeningExternalTest is OpeningFixture {
    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }

    function _activateBothAtClose() internal {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
    }

    function _feedAt(int24 tick) internal {
        refFeed.set(_priceAt(tick), tick, uint64(vm.getBlockTimestamp()));
    }

    function _expectClosed() internal {
        vm.expectRevert(_notOpen());
        _small(true);
        assertFalse(_isOpen());
    }

    function test_openableFollowsPhaseConsentPauseAndReference() public {
        assertFalse(vault1.openable(), "Setup");
        _activateBothAtClose();
        assertTrue(vault1.openable());
        _consent(true, 0);
        assertFalse(vault1.openable(), "consent revoked");
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        assertTrue(vault1.openable());
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        assertFalse(vault1.openable(), "paused");
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(false);
        assertTrue(vault1.openable());
        _feedAt(currentTick + 601);
        assertFalse(vault1.openable(), "spot beyond maxSpotDeviation of the oracle");
        _feedAt(currentTick + 600);
        assertTrue(vault1.openable());
        refFeed.set(_priceAt(currentTick) * 2, currentTick, uint64(vm.getBlockTimestamp()));
        assertFalse(vault1.openable(), "price incoherent with its tick");
        refFeed.set(_priceAt(currentTick), currentTick, uint64(vm.getBlockTimestamp() - 3601));
        assertFalse(vault1.openable(), "stale");
        _feedAt(currentTick);
        vm.mockCallRevert(address(refFeed), abi.encodeWithSelector(IReferenceOracle.read.selector), "");
        assertFalse(vault1.openable(), "the oracle read reverts");
        vm.clearMockedCalls();
        assertTrue(vault1.openable());
        _exitAll(vault1, investor1);
        assertFalse(vault1.openable(), "Closed");
    }

    /// The oracle ages past oracleMaxAge while both consents are still live: the pool stays closed
    /// until the feed is fresh again. The boundary second opens.
    function test_aStaleOracleKeepsThePoolClosed() public {
        uint256 fed = vm.getBlockTimestamp();
        _activateBothAtClose();
        vm.warp(fed + policy.oracleMaxAge);
        uint256 snap = vm.snapshotState();
        _small(true);
        assertTrue(_isOpen(), "at oracleMaxAge the feed is still fresh");
        vm.revertToState(snap);
        vm.warp(fed + policy.oracleMaxAge + 1);
        assertGe(vault1.openConsentUntil(), vm.getBlockTimestamp(), "vault1's consent is live");
        assertGe(vault2.openConsentUntil(), vm.getBlockTimestamp(), "vault2's consent is live");
        _expectClosed();
        _feedAt(currentTick);
        _small(true);
        assertTrue(_isOpen());
    }

    /// An oracle whose read reverts keeps the pool closed with PoolNotOpen, whatever the revert
    /// reason; holders exit in kind meanwhile; once the oracle reads again the pool opens.
    function test_aRevertingOracleKeepsThePoolClosedAndExitsStillWork() public {
        _activateBothAtClose();
        bytes memory read = abi.encodeWithSelector(IReferenceOracle.read.selector);
        vm.mockCallRevert(address(refFeed), read, "");
        _expectClosed();
        vm.mockCallRevert(address(refFeed), read, abi.encodeWithSignature("OracleDown(uint256)", 7));
        _expectClosed();
        vm.startPrank(investor1);
        (uint256 a0, uint256 a1) = vault1.exit(vault1.balanceOf(investor1) / 2, investor1, 0, 0);
        vm.stopPrank();
        assertGt(a0, 0);
        assertGt(a1, 0);
        _expectClosed();
        vm.clearMockedCalls();
        _small(true);
        assertTrue(_isOpen());
    }

    /// The opening is bound by maxSpotDeviation as activation is: an oracle 600 ticks from spot
    /// opens, 601 does not, in either direction.
    function test_theOpeningIsBoundByMaxSpotDeviation() public {
        _activateBothAtClose();
        int24[2] memory signs = [int24(1), -1];
        for (uint256 k; k < 2; ++k) {
            uint256 snap = vm.snapshotState();
            _feedAt(currentTick + signs[k] * 601);
            _expectClosed();
            _feedAt(currentTick + signs[k] * 600);
            _small(true);
            assertTrue(_isOpen());
            vm.revertToState(snap);
        }
    }
}

/// @dev Gas of the swap that opens trading (0.01 token0 in, sent by the arbitrageur's address), and of
/// the same swap one block later, with both vaults activated under a one-hour consent. Measured as
/// gasleft() around the router call; the later swap runs with the storage the first one warmed.
abstract contract OpeningSwapGas is OpeningFixture {
    function _swapGas() internal returns (uint256 used) {
        SwapParams memory p = SwapParams(true, -int256(0.01 ether), TickMath.MIN_SQRT_PRICE + 1);
        PoolSwapTest.TestSettings memory settings = PoolSwapTest.TestSettings(false, false);
        vm.prank(ARB);
        uint256 g = gasleft();
        router.swap(pool, p, settings, "");
        used = g - gasleft();
    }

    function test_gasOfTheOpeningSwap() public {
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        vault2.activate(1);
        vm.roll(vm.getBlockNumber() + 1);
        uint256 opening = _swapGas();
        assertTrue(_isOpen());
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.roll(vm.getBlockNumber() + 1);
        uint256 later = _swapGas();
        console2.log(_selfReferenced() ? "hook-referenced pair" : "external-oracle pair");
        console2.log("  opening swap gas", opening);
        console2.log("  same swap one block later", later);
        assertGt(opening, later);
    }
}

contract Round3OpeningGasHookReferencedTest is OpeningSwapGas {}

contract Round3OpeningGasExternalTest is OpeningSwapGas {
    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }
}
