// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {SelfReferenceFixture} from "test/Flow.t.sol";
import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {VennorHook} from "src/VennorHook.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";

/// @dev The trading gate keeps spot at the creation price until both vaults leave Setup.
/// With the hook as the reference, activate() compares spot with a reference derived from
/// that same spot, so nothing ties the activation price to the outside market. Before
/// Amendment 2.3 anyone could activate at any time between depositClose and expiry, and the
/// first swap after trading opened took the difference. Now activate and the hook's trading
/// gate both need each exposed curator's live consent.
contract RefuteStaleActivationTest is SelfReferenceFixture {
    using StateLibrary for PoolManager;
    using PoolIdLibrary for PoolKey;

    address internal constant ARB = address(0xA4B);

    event TradingOpened(bytes32 indexed poolId);

    struct Result {
        int256 arbProfit;
        int256 vault1Change;
        int256 vault2Change;
        int256 vault1Before;
    }

    function setUp() public override {
        super.setUp();
        coin0.mint(ARB, 1000 ether);
        coin1.mint(ARB, 2_000_000e6);
        vm.startPrank(ARB);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _priceAt(int24 tick) internal pure returns (uint256) {
        uint160 s = TickMath.getSqrtPriceAtTick(tick);
        return FullMath.mulDiv(s, uint256(s) * 1e18, 1 << 192);
    }

    function _valueAt(StrategyVault v, uint256 price) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return int256(FullMath.mulDiv(a0, price, 1e18) + a1);
    }

    /// @param drift ticks the outside market moved after the pool was created.
    function attack(int24 drift, uint256 waited) external returns (Result memory r) {
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        vm.warp(vm.getBlockTimestamp() + waited);
        vm.roll(vm.getBlockNumber() + 1);
        r.vault1Before = _valueAt(vault1, market);
        int256 v2 = _valueAt(vault2, market);
        int256 a0 = int256(coin0.balanceOf(ARB));
        int256 a1 = int256(coin1.balanceOf(ARB));
        vm.startPrank(ARB);
        vault1.activate(1);
        vault2.activate(1);
        bool down = drift < 0;
        int24 target = marketTick > center + 1199 ? center + 1199 : marketTick < center - 1199 ? center - 1199 : marketTick;
        router.swap(
            pool,
            SwapParams(down, down ? -int256(1000 ether) : -int256(1_000_000e6), TickMath.getSqrtPriceAtTick(target)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        vm.stopPrank();
        a0 = int256(coin0.balanceOf(ARB)) - a0;
        a1 = int256(coin1.balanceOf(ARB)) - a1;
        r.arbProfit = a1 + a0 * int256(market) / 1e18;
        r.vault1Change = _valueAt(vault1, market) - r.vault1Before;
        r.vault2Change = _valueAt(vault2, market) - v2;
    }

    /// @dev At depositClose each curator consents for the hour after it, the longest window
    /// approveOpen allows, as a curator who approves the creation price at creation would.
    function _consentForOpeningHour() internal {
        vm.warp(policy.depositClose);
        uint48 until = uint48(policy.depositClose + 1 hours);
        vm.prank(curatorAddress(true));
        vault1.approveOpen(until);
        vm.prank(curatorAddress(false));
        vault2.approveOpen(until);
    }

    /// @notice Econ F1, fixed by the curator's live consent (Amendment 2.3). The stale activation
    /// that econ F1 arbitraged three days after creation is now refused: neither vault's consent
    /// is live, so activate reverts OpenNotApproved for anyone, at every drift, and the pool
    /// never opens at the creation price.
    function test_EconF1_fixed_staleActivationIsRefusedOnceConsentLapsed() public {
        _consentForOpeningHour();
        int24[7] memory drifts = [int24(300), 600, 900, 1140, -1140, 2400, -2400];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            vm.expectRevert(StrategyVault.OpenNotApproved.selector);
            this.attack(drifts[i], 3 days);
            vm.revertToState(snap);
        }
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.startPrank(ARB);
        vm.expectRevert(StrategyVault.OpenNotApproved.selector);
        vault1.activate(1);
        vm.expectRevert(StrategyVault.OpenNotApproved.selector);
        vault2.activate(1);
        vm.stopPrank();
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Setup));
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Setup));
        (,,, bool open) = liquidityHook.mark();
        assertFalse(open);
    }

    /// Econ F1, fixed for the expired-peer release. vault1 is activated by anyone at depositClose
    /// while its curator's consent is live; vault2 never activates and expires a week later. The
    /// expiry no longer opens trading at the creation price on its own: vault1's consent lapsed,
    /// so the arbitrage swap reverts PoolNotOpen. Its mandate has expired too, so since Amendment 4.2
    /// its curator cannot approve again and the pool stays closed until vault1's last share exits.
    function test_EconF1_fixed_expiredPeerReleaseNeedsTheActiveVaultsLiveConsent() public {
        _consentForOpeningHour();
        vm.warp(vm.getBlockTimestamp() + 11);
        vm.prank(ARB);
        vault1.activate(1);
        int24 marketTick = currentTick + 900;
        vm.warp(policy.expiry + 1);
        vm.roll(vm.getBlockNumber() + 1);
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Setup), "vault2 never activated");
        SwapParams memory arb = SwapParams(false, -int256(1_000_000e6), TickMath.getSqrtPriceAtTick(marketTick));
        vm.prank(ARB);
        vm.expectRevert(_hookError(IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector));
        router.swap(pool, arb, PoolSwapTest.TestSettings(false, false), "");
        (, int24 spot,,) = core.getSlot0(pool.toId());
        assertEq(spot, currentTick, "still the creation price");

        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        vm.prank(ARB);
        vm.expectRevert(_hookError(IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector));
        router.swap(pool, arb, PoolSwapTest.TestSettings(false, false), "");
        (,,, bool open) = liquidityHook.mark();
        assertFalse(open);
    }

    /// Nothing in activate() looks outside the pool: the reference it loads is spot itself.
    function test_hookReferenceAtActivationIsTheCreationPrice() public {
        vm.warp(vm.getBlockTimestamp() + 3 days);
        (, int24 refTick, uint64 at) = liquidityHook.read();
        assertEq(refTick, currentTick, "three days later the reference is still the creation tick");
        assertEq(at, vm.getBlockTimestamp(), "and reads fresh, so oracleMaxAge never trips");
        consentAndActivate(vm, vault1);
        (, int24 spot,,) = core.getSlot0(pool.toId());
        assertEq(spot, currentTick);
    }
}

/// Control on the external-oracle fixture: an oracle at the market refuses an activation
/// more than maxSpotDeviation away, so the same drift cannot be activated into.
contract RefuteStaleActivationExternalControlTest is NativeFixture {
    function setUp() public override {
        _setUpSeeded();
    }

    function test_externalOracleRefusesActivationPastSpotDeviation() public {
        vm.warp(vm.getBlockTimestamp() + 3 days);
        int24 marketTick = currentTick + 900;
        uint160 s = TickMath.getSqrtPriceAtTick(marketTick);
        refFeed.set(FullMath.mulDiv(s, uint256(s) * 1e18, 1 << 192), marketTick, uint64(vm.getBlockTimestamp()));
        renewConsent(vm, vault1);
        vm.expectRevert(StrategyVault.InvalidReference.selector);
        vault1.activate(1);
    }
}
