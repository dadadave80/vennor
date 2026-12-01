// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {RefuteBase} from "test/refute/RefuteLifecycle.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {VennorHook} from "src/VennorHook.sol";

/// @dev Item 3: opening consent, pause, lapse and expiry in any order for the two vaults, on the
/// hook-referenced pair with no consent in setUp. A walk of random actions; after each, the swap
/// that would open trading is tried in a snapshot and compared with the readiness rule of
/// Amendment 3.2 as the code states it, and every exit pays its pro rata share.
contract Review3ConsentWalkTest is OpeningFixture {
    struct Model {
        uint256 consent;
        bool paused;
    }

    Model[2] internal models;
    address[2] internal holders;
    uint256 internal opened;
    uint256 internal closedChecks;
    /// open states by (vault1 phase, vault2 phase), index phase1 * 3 + phase2
    uint256[9] internal openedBy;

    function setUp() public override {
        super.setUp();
        holders[0] = investor1;
        holders[1] = investor2;
    }

    function _v(uint256 i) internal view returns (StrategyVault) {
        return i == 0 ? vault1 : vault2;
    }

    function _ready(uint256 i) internal view returns (bool) {
        StrategyVault v = _v(i);
        VennorTypes.Phase p = v.phase();
        if (p == VennorTypes.Phase.Closed) return true;
        if (p == VennorTypes.Phase.Setup) return block.timestamp > policy.expiry;
        return block.timestamp <= models[i].consent && !models[i].paused && block.timestamp <= policy.expiry;
    }

    function tryOpen() external {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function _checkGate() internal {
        bool gate = _ready(0) && _ready(1);
        // On the hook-referenced pair a swap that ends with no in-range liquidity reverts after the
        // gate has passed: with no Active position there is nothing to trade against.
        bool empty = StateLibrary.getLiquidity(core, PoolIdLibrary.toId(pool)) == 0;
        uint256 snap = vm.snapshotState();
        (bool ok, bytes memory ret) = address(this).call(abi.encodeCall(this.tryOpen, ()));
        vm.revertToState(snap);
        assertEq(ok, gate && !empty, "the latch follows the readiness rule");
        if (!ok) {
            bytes memory reason = gate ? _hookError(IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector) : _notOpen();
            assertEq(keccak256(ret), keccak256(reason), "the revert names the gate or the empty pool");
            ++closedChecks;
        } else {
            ++opened;
            ++openedBy[uint8(vault1.phase()) * 3 + uint8(vault2.phase())];
        }
    }

    function _step(uint256 r) internal {
        uint256 i = r % 2;
        StrategyVault v = _v(i);
        // weighted towards consent and activation so that open states are reached
        uint8[16] memory weights = [0, 0, 0, 0, 0, 1, 2, 2, 3, 4, 4, 4, 5, 5, 6, 7];
        uint256 action = weights[(r >> 8) % 16];
        uint256 now_ = vm.getBlockTimestamp();
        if (action == 0) {
            uint256[6] memory ks = [uint256(0), 1, 3600, 3601, 3600, 1800];
            uint256 k = ks[(r >> 16) % 6];
            uint256 until = k == 0 ? 0 : now_ + k;
            vm.prank(curatorAddress(i == 0));
            if (now_ > policy.expiry) {
                vm.expectRevert(StrategyVault.MandateExpired.selector);
                v.approveOpen(uint48(until));
            } else if (k > 3600) {
                vm.expectRevert(StrategyVault.InvalidState.selector);
                v.approveOpen(uint48(until));
            } else {
                v.approveOpen(uint48(until));
                models[i].consent = until;
            }
        } else if (action == 1) {
            bool paused = !models[i].paused;
            vm.prank(curatorAddress(i == 0));
            v.setManagementPaused(paused);
            models[i].paused = paused;
        } else if (action == 2 || action == 3) {
            uint256[8] memory ds = [uint256(1), 1, 59, 600, 1800, 3601, 2 days, 8 days];
            vm.warp(now_ + ds[(r >> 16) % 8]);
            vm.roll(vm.getBlockNumber() + 1);
        } else if (action == 4 || action == 5) {
            bool canActivate = v.phase() == VennorTypes.Phase.Setup && v.totalSupply() != 0
                && now_ >= policy.depositClose && !models[i].paused && now_ <= policy.expiry && now_ <= models[i].consent;
            (bool ok,) = address(v).call(abi.encodeCall(StrategyVault.activate, (1)));
            assertEq(ok, canActivate, "activate follows phase, pause, expiry and live consent");
        } else if (action == 6) {
            _exitShare(i, false);
        } else {
            _exitShare(i, true);
        }
    }

    function _exitShare(uint256 i, bool all) internal {
        StrategyVault v = _v(i);
        address h = holders[i];
        uint256 shares = v.balanceOf(h);
        if (shares == 0 || v.phase() == VennorTypes.Phase.Closed) return;
        if (!all) shares /= 2;
        uint256 supply = v.totalSupply();
        (uint256 t0, uint256 t1) = v.totalAssets();
        vm.prank(h);
        (uint256 a0, uint256 a1) = v.exit(shares, h, 0, 0);
        assertApproxEqAbs(a0, t0 * shares / supply, 1e6, "pro rata token0");
        assertApproxEqAbs(a1, t1 * shares / supply, 2, "pro rata token1");
        if (shares == supply) assertEq(uint8(v.phase()), uint8(VennorTypes.Phase.Closed));
    }

    function walk(uint256 seed, uint256 steps) external returns (uint256, uint256, uint256[9] memory) {
        vm.warp(policy.depositClose);
        for (uint256 s; s < steps; ++s) {
            uint256 r = uint256(keccak256(abi.encode(seed, s)));
            _step(r);
            _checkGate();
        }
        return (opened, closedChecks, openedBy);
    }

    function test_Review3_consentWalkFollowsTheReadinessRule(uint256 seed) public {
        this.walk(seed, 14);
    }

    /// The walk is not vacuous: over 200 fixed seeds a good share of the checked states open.
    function test_Review3_consentWalkReachesOpenStates() public {
        uint256 open;
        uint256 closed;
        uint256 walksThatOpened;
        uint256[9] memory by;
        for (uint256 k; k < 200; ++k) {
            uint256 snap = vm.snapshotState();
            (uint256 o, uint256 c, uint256[9] memory b) = this.walk(uint256(keccak256(abi.encode("walk", k))), 30);
            vm.revertToState(snap);
            open += o;
            closed += c;
            if (o != 0) ++walksThatOpened;
            for (uint256 j; j < 9; ++j) by[j] += b[j];
        }
        // phases: 0 Setup, 1 Active, 2 Closed
        for (uint256 j; j < 9; ++j) {
            if (by[j] != 0) console2.log("open with phases (vault1*3+vault2), count", j, by[j]);
        }
        assertGt(by[1 * 3 + 1], 0, "both Active");
        assertGt(by[2 * 3 + 1] + by[1 * 3 + 2], 0, "one Closed, one Active");
        // both mandates share one expiry, and an expired Active vault is never openable (Amendment 4.2)
        assertEq(by[0 * 3 + 1] + by[1 * 3 + 0], 0, "one Setup past expiry, one Active: never");
        console2.log("gate checks open", open);
        console2.log("gate checks closed", closed);
        console2.log("walks with an open state", walksThatOpened);
        assertGt(open, 300);
        // 58 of 200 walks open since Amendment 4.2 (an expired Active vault no longer opens)
        assertGt(walksThatOpened, 50);
    }

    /// Every ordering of the two vaults' activation, revocation, pause and lapse, with the second
    /// vault acting last: the pool opens only in the second when both are ready.
    function test_Review3_orderingTable() public {
        vm.warp(policy.depositClose);
        // both consent and activate
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        models[0].consent = models[1].consent = vm.getBlockTimestamp() + 1 hours;
        vault1.activate(1);
        vault2.activate(1);
        _checkGate();
        // vault1 revokes, vault2 pauses, vault1 re-approves, vault2 unpauses
        _consent(true, 0);
        models[0].consent = 0;
        _checkGate();
        vm.prank(curatorAddress(false));
        vault2.setManagementPaused(true);
        models[1].paused = true;
        _checkGate();
        _consent(true, vm.getBlockTimestamp() + 1);
        models[0].consent = vm.getBlockTimestamp() + 1;
        _checkGate();
        vm.prank(curatorAddress(false));
        vault2.setManagementPaused(false);
        models[1].paused = false;
        _checkGate();
        // the last second of vault1's consent, then one past it
        vm.warp(vm.getBlockTimestamp() + 1);
        _checkGate();
        vm.warp(vm.getBlockTimestamp() + 1);
        _checkGate();
        // past both mandates' expiry: an Active vault with a lapsed consent still holds the pool
        vm.warp(uint256(policy.expiry) + 1);
        _checkGate();
        // no fresh approval after expiry (Amendment 4.2): the pool stays closed
        for (uint256 i; i < 2; ++i) {
            vm.prank(curatorAddress(i == 0));
            vm.expectRevert(StrategyVault.MandateExpired.selector);
            _v(i).approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        }
        assertFalse(vault1.openable(), "an expired Active vault is not openable");
        _checkGate();
        console2.log("gate checks open / closed", opened, closedChecks);
    }
}

/// @dev "Its last share exits" as the release of a closed pool can be withheld by any holder, and
/// a single wei of shares put beyond reach by a transfer withholds it for good (held: Amendment
/// 3.5 names the release "its last share exits", which every holder controls).
contract Review3LastShareTest is OpeningFixture {
    function test_Review3_aDustShareWithholdsTheLastShareRelease() public {
        uint256 t = policy.depositClose;
        vm.warp(t);
        _consent(true, t + 100);
        vault1.activate(1);
        _consent(false, t + 1 hours);
        vault2.activate(1);
        vm.warp(t + 101);
        // vault1's consent lapsed; its curator is gone. Its holder leaves all but one wei, which
        // was sent to an address nobody controls.
        vm.startPrank(investor1);
        vault1.transfer(address(0xdead), 1);
        vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        assertEq(vault1.totalSupply(), 1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Active));
        // vault2 consents again and again: the pool never opens, through vault1's expiry, after
        // which vault2's curator can no longer consent (Amendment 4.2)
        uint256[3] memory times = [t + 2 hours, t + 3 days, uint256(policy.expiry) + 30 days];
        for (uint256 k; k < times.length; ++k) {
            vm.warp(times[k]);
            if (times[k] > policy.expiry) {
                vm.prank(curatorAddress(false));
                vm.expectRevert(StrategyVault.MandateExpired.selector);
                vault2.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
            } else {
                _consent(false, vm.getBlockTimestamp() + 1 hours);
            }
            vm.expectRevert(_notOpen());
            vm.prank(ARB);
            router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        }
        // vault2's holders can only leave in kind
        (uint256 a0, uint256 a1) = _exitAll(vault2, investor2);
        assertGt(a0, 0);
        assertGt(a1, 0);
    }
}

/// @dev After the opening: an in-kind exit with a flow open, the vault paused and its mandate
/// expired, pays pro rata and closes the flow; the last share then closes the vault.
contract Review3ExitAfterOpenTest is RefuteBase {
    function test_Review3_exitWithAFlowOpenPausedAndExpired() public {
        _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        vm.prank(_curator(true));
        vault1.setManagementPaused(true);
        vm.warp(uint256(policy.expiry) + 1 days);
        vm.roll(vm.getBlockNumber() + 1);
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        vm.startPrank(investor1);
        (uint256 a0, uint256 a1) = vault1.exit(0.5 ether, investor1, 0, 0);
        assertApproxEqAbs(a0, t0 / 2, 1e6);
        assertApproxEqAbs(a1, t1 / 2, 2);
        assertFalse(_isOpen(vault1), "the exit closed the flow");
        vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
    }
}
