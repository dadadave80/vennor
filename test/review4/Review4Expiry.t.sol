// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";

/// @dev R4-3 on OpeningFixture (hook-referenced, fee 0.30%): vault1 consents and activates at
/// depositClose; vault2 never activates and stays in Setup.
abstract contract Review4ExpiryBase is OpeningFixture {
    function _activateOnlyVault1() internal {
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Active));
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Setup));
    }
}

/// @dev Both mandates share one expiry (the fixture's default).
contract Review4EqualExpiryTest is Review4ExpiryBase {
    /// R4-3, open for a sentence in 3.5/4.2. With one shared expiry, vault2 in Setup becomes ready
    /// at the same second vault1, Active, stops being openable, so the Setup peer's expiry can no
    /// longer open the pool. Its gate passes only once vault1's last share exits.
    function test_statedLimit_R4_equalExpiriesTheSetupPeerNeverReleasesThePool() public {
        _activateOnlyVault1();
        assertEq(_mandate(true).expiry, _mandate(false).expiry, "one expiry");
        vm.expectRevert(_notOpen());
        _small(true);
        // at the expiry second vault2 is not yet expired in Setup; one second later vault1 is
        // expired Active and cannot consent again
        vm.warp(uint256(policy.expiry));
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        vm.expectRevert(_notOpen());
        _small(true);
        vm.warp(uint256(policy.expiry) + 1);
        assertGt(vault1.openConsentUntil(), vm.getBlockTimestamp(), "consent still live");
        assertFalse(vault1.openable(), "expired Active");
        vm.expectRevert(_notOpen());
        _small(true);
        vm.warp(uint256(policy.expiry) + 30 days);
        vm.expectRevert(_notOpen());
        _small(true);
        assertFalse(_isOpen(), "still closed");
        // vault1's last share exits: the gate in beforeSwap passes. vault2 never added liquidity,
        // so the swap then fails in afterSwap on an empty pool, not on PoolNotOpen.
        _exitAll(vault1, investor1);
        vm.expectRevert(_hookError(IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector));
        _small(true);
    }
}

/// @dev vault2's mandate expires one day before vault1's.
contract Review4EarlierPeerExpiryTest is Review4ExpiryBase {
    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        if (!first) m.expiry -= 1 days;
    }

    /// With the Setup peer's mandate expiring first, its expiry still releases the pool while
    /// vault1 is openable.
    function test_Review4_anEarlierSetupPeerExpiryStillReleasesThePool() public {
        _activateOnlyVault1();
        uint256 peerExpiry = _mandate(false).expiry;
        vm.warp(peerExpiry);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        vm.expectRevert(_notOpen());
        _small(true);
        vm.warp(peerExpiry + 1);
        assertTrue(vault1.openable(), "vault1 openable");
        _small(true);
        assertTrue(_isOpen(), "the Setup peer's expiry releases the pool");
    }
}
