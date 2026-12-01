// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {NativeFixture, NativeTestToken, NativeTestOracle} from "test/helpers/NativeFixture.sol";
import {ContractCuratorWallet} from "test/ContractCurator.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";

/// @dev Round 2 refute, opening consent and activation (spec 2.3). Copied from the refuter's
/// worktree (r2-opening, test/refute2/), one file per report: OpeningFixture, then the timing,
/// mandate, curator and held tests.

/// @dev The builders' pair (fee 0.30%, spacing 60, each vault 20 token0 + 40,000 token1 at
/// 2,000, ranges centre +-1,200) with no opening consent given in setUp: every test sets each
/// curator's consent itself. Hook-referenced by default with the factory's displacement cap
/// (fee / 100 - 1 = 29 ticks); external-oracle when `_selfReferenced` is false (maxSpotDeviation 600,
/// as in NativeFixture).
abstract contract OpeningFixture is NativeFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    address internal constant ARB = address(0xA4B);

    function _selfReferenced() internal pure virtual returns (bool) {
        return true;
    }

    /// @dev The vaults' oracle, chosen once the hook and refFeed exist.
    function _reference() internal virtual returns (IReferenceOracle) {
        return _selfReferenced() ? IReferenceOracle(address(liquidityHook)) : refFeed;
    }

    function setUp() public virtual override {
        vm.warp(1_800_000_000);
        core = new PoolManager(address(this));
        clearing = new PairClearinghouse(core, address(this));
        NativeTestToken x = new NativeTestToken();
        NativeTestToken y = new NativeTestToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        coin0.setDecimals(18);
        coin1.setDecimals(6);
        refFeed = new NativeTestOracle();
        initialSqrtPrice = 3543191142285914205922034;
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        center = currentTick / 60 * 60;
        if (center > currentTick) center -= 60;
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        bytes memory init = abi.encodePacked(type(VennorHook).creationCode, abi.encode(core, address(this)));
        bytes32 salt;
        for (uint256 i;; ++i) {
            salt = bytes32(i);
            address predicted = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(init)))))
            );
            if (uint160(predicted) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS) break;
        }
        liquidityHook = new VennorHook{salt: salt}(core, address(this));
        pool = PoolKey(
            Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), 3000, 60, IHooks(address(liquidityHook))
        );
        policy = VennorTypes.Mandate({
            initialLower: center - 1200,
            initialUpper: center + 1200,
            minWidth: 120,
            maxWidth: 3600,
            maxCenterDeviation: 1200,
            maxSpotDeviation: _selfReferenced() ? int24(29) : int24(600),
            minRebalanceInterval: 60,
            oracleMaxAge: 3600,
            depositClose: uint64(vm.getBlockTimestamp() + 10),
            expiry: uint64(vm.getBlockTimestamp() + 7 days),
            maxIdleBps: 2000,
            minBaseValueBps: 1500,
            maxBaseValueBps: 8500,
            maxActionCostBps: 100,
            sessionBudgetQuote: 1000e6,
            roundingToleranceQuote: 10
        });
        IReferenceOracle ref = _reference();
        vault1 = new StrategyVault(core, pool, curatorAddress(true), address(clearing), ref, _mandate(true), address(this));
        vault2 = new StrategyVault(core, pool, curatorAddress(false), address(clearing), ref, _mandate(false), address(this));
        liquidityHook.registerVault(address(vault1));
        liquidityHook.registerVault(address(vault2));
        liquidityHook.seal();
        clearing.registerPair(address(vault1), address(vault2));
        core.initialize(pool, initialSqrtPrice);
        coin0.mint(address(this), 1000 ether);
        coin1.mint(address(this), 2_000_000e6);
        coin0.approve(address(vault1), type(uint256).max);
        coin1.approve(address(vault1), type(uint256).max);
        coin0.approve(address(vault2), type(uint256).max);
        coin1.approve(address(vault2), type(uint256).max);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vault1.deposit(20 ether, 40_000e6, 1 ether, investor1);
        vault2.deposit(20 ether, 40_000e6, 1 ether, investor2);
        router = new PoolSwapTest(core);
        coin0.mint(ARB, 1000 ether);
        coin1.mint(ARB, 2_000_000e6);
        vm.startPrank(ARB);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _vault(bool first) internal view returns (StrategyVault) {
        return first ? vault1 : vault2;
    }

    function _consent(bool first, uint256 until) internal {
        vm.prank(curatorAddress(first));
        _vault(first).approveOpen(uint48(until));
    }

    function _exitAll(StrategyVault v, address holder) internal returns (uint256 a0, uint256 a1) {
        vm.startPrank(holder);
        (a0, a1) = v.exit(v.balanceOf(holder), holder, 0, 0);
        vm.stopPrank();
    }

    function _isOpen() internal view returns (bool open) {
        (,,, open) = liquidityHook.mark();
    }

    function _hookError(bytes4 callback, bytes4 reason) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(liquidityHook),
            callback,
            abi.encodeWithSelector(reason),
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    function _notOpen() internal view returns (bytes memory) {
        return _hookError(IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector);
    }

    function _priceAt(int24 tick) internal pure returns (uint256) {
        uint160 s = TickMath.getSqrtPriceAtTick(tick);
        return FullMath.mulDiv(s, uint256(s) * 1e18, 1 << 192);
    }

    /// @dev A vault's whole entitlement (position, fees, idle, flow claims) valued at `price`.
    function _valueAt(StrategyVault v, uint256 price) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return int256(FullMath.mulDiv(a0, price, 1e18) + a1);
    }

    function _bps(int256 change, int256 base) internal pure returns (int256) {
        return change * 1_000_000 / base;
    }

    function _small(bool zeroForOne) internal {
        vm.prank(ARB);
        router.swap(
            pool,
            SwapParams(zeroForOne, zeroForOne ? -0.01 ether : -int256(20e6), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    /// @dev Round 1's arbitrage: swap to the market tick, stopping one tick inside the initial
    /// ranges' edge (+-1,199) when the market lies beyond it. Profit at the market price.
    function _arbTo(int24 marketTick) internal returns (int256 profit) {
        uint256 market = _priceAt(marketTick);
        (, int24 spot,,) = core.getSlot0(pool.toId());
        int24 target = marketTick > center + 1199
            ? center + 1199
            : marketTick < center - 1199 ? center - 1199 : marketTick;
        bool down = target < spot;
        int256 a0 = int256(coin0.balanceOf(ARB));
        int256 a1 = int256(coin1.balanceOf(ARB));
        vm.prank(ARB);
        router.swap(
            pool,
            SwapParams(down, down ? -int256(1000 ether) : -int256(1_000_000e6), TickMath.getSqrtPriceAtTick(target)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        a0 = int256(coin0.balanceOf(ARB)) - a0;
        a1 = int256(coin1.balanceOf(ARB)) - a1;
        profit = a1 + a0 * int256(market) / 1e18;
    }

    function _log(string memory label, int256 value) internal pure {
        console2.log(label, value);
    }
}

/// @dev Spec 2.3 makes each exposed vault's consent a time window, not a price. The vault that
/// becomes ready last decides when, inside the other vault's window, the frozen creation price
/// meets the market (stated limit, Amendment 3.5). Here vault2 is the victim: at depositClose its
/// curator consents for the longest window approveOpen allows, MAX_OPEN_CONSENT (one hour), and it
/// is activated. vault1's curator never consents during that hour, so the pool stays closed (the
/// design working). In the window's last second the outside market has moved `drift` ticks, and
/// vault1's side opens the pool at that moment.
contract RefuteR2OpeningTimingTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    struct Outcome {
        int256 victimBefore;
        int256 victimChange;
        int256 peerBefore;
        int256 peerChange;
        int256 arbProfit;
        uint256 victimBudgetAfter;
    }

    function _victimReady() internal {
        uint256 close = policy.depositClose;
        vm.warp(close);
        _consent(false, close + vault2.MAX_OPEN_CONSENT());
        vm.prank(ARB);
        vault2.activate(1);
    }

    /// @dev vault2's flow of 4 token0 at the creation price.
    function _creationPriceOrder() internal view returns (PairClearinghouse.Intent memory a) {
        (uint256 p0,,) = liquidityHook.read();
        a = intent(false, true, 4 ether, FullMath.mulDivRoundingUp(4 ether, p0, 1e18));
        a.minPriceWad = p0 * 999 / 1000;
        a.maxPriceWad = p0 * 1001 / 1000;
        a.deadline = uint64(policy.depositClose + 1 hours);
    }

    /// @dev vault2's curator tries to rest 4 token0 at the creation price while the pool is closed.
    function _restOrder() internal {
        vm.warp(policy.depositClose + 61);
        PairClearinghouse.Intent memory a = _creationPriceOrder();
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_2));
    }

    function _atWindowEnd() internal {
        vm.warp(policy.depositClose + vault2.MAX_OPEN_CONSENT());
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// vault1 never activates; its only holder leaves in kind (vault1 Closed, so ready) and the
    /// arbitrage opens the pool in the same block. vault1's side carries no exposure at all.
    /// With `withOrder` vault2 first tries to rest an order while the pool is closed.
    function closingPeer(int24 drift, bool withOrder) external returns (Outcome memory o) {
        _victimReady();
        if (withOrder) _restOrder();
        _atWindowEnd();
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        o.victimBefore = _valueAt(vault2, market);
        assertFalse(_isOpen(), "closed for the whole hour");
        _exitAll(vault1, investor1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        o.arbProfit = _arbTo(marketTick);
        assertTrue(_isOpen());
        o.victimChange = _valueAt(vault2, market) - o.victimBefore;
        o.victimBudgetAfter = vault2.remainingBudgetQuote();
    }

    /// vault1's curator consents in the window's last second, anyone activates vault1, and the
    /// arbitrage opens the pool in the same block. Both vaults are exposed.
    function consentingPeer(int24 drift) external returns (Outcome memory o) {
        _victimReady();
        _atWindowEnd();
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        o.victimBefore = _valueAt(vault2, market);
        o.peerBefore = _valueAt(vault1, market);
        _consent(true, vm.getBlockTimestamp());
        vm.prank(ARB);
        vault1.activate(1);
        o.arbProfit = _arbTo(marketTick);
        assertTrue(_isOpen());
        o.victimChange = _valueAt(vault2, market) - o.victimBefore;
        o.peerChange = _valueAt(vault1, market) - o.peerBefore;
        o.victimBudgetAfter = vault2.remainingBudgetQuote();
    }

    function _drifts() internal pure returns (int24[6] memory) {
        return [int24(300), 900, 2400, -300, -900, -2400];
    }

    /// @notice The peer's holders time the opening. vault2's curator consented to "open at the
    /// creation price during the opening hour"; the hour's drift is chosen by vault1's side.
    function test_statedLimit_peerTimesTheOpeningInsideTheVictimsConsentWindow_closedPeer() public {
        int24[6] memory drifts = _drifts();
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            Outcome memory o = this.closingPeer(drifts[i], false);
            vm.revertToState(snap);
            console2.log("drift", int256(drifts[i]));
            console2.log("  victim vault2 change (token1 atoms)", o.victimChange);
            console2.log("  victim vault2 change (bps x100)", _bps(o.victimChange, o.victimBefore));
            console2.log("  arbitrageur profit (token1 atoms)", o.arbProfit);
            console2.log("  victim budget after", o.victimBudgetAfter);
            assertLt(o.victimChange, 0, "the victim loses");
            assertGt(o.arbProfit, 0, "the opener's arbitrage profits");
            assertApproxEqAbs(o.arbProfit, -o.victimChange, 10, "profit is the victim's loss");
            assertEq(o.victimBudgetAfter, policy.sessionBudgetQuote, "nothing is charged to the victim's budget");
        }
    }

    /// @notice The same with vault1's curator granting its own consent in the window's last second.
    function test_statedLimit_peerTimesTheOpeningInsideTheVictimsConsentWindow_consentingPeer() public {
        int24[6] memory drifts = _drifts();
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            Outcome memory o = this.consentingPeer(drifts[i]);
            vm.revertToState(snap);
            console2.log("drift", int256(drifts[i]));
            console2.log("  victim vault2 change (token1 atoms)", o.victimChange);
            console2.log("  victim vault2 change (bps x100)", _bps(o.victimChange, o.victimBefore));
            console2.log("  peer vault1 change (token1 atoms)", o.peerChange);
            console2.log("  arbitrageur profit (token1 atoms)", o.arbProfit);
            assertLt(o.victimChange, 0, "the victim loses");
            assertGt(o.arbProfit, -o.peerChange, "the arbitrage takes more than the peer vault lost");
        }
    }

    /// @notice vault2's curator cannot rest an order at the creation price while the pool is
    /// closed: openFlow reverts PoolNotOpen, so no order is resting when the frozen price first
    /// meets the market. Once the first swap has opened trading, the same FlowIntent still cannot
    /// rest, since it starts before the opening (Amendment 4.1); one signed to start in the next
    /// second rests then.
    function test_anOrderCannotRestWhileThePoolIsClosed() public {
        int24[3] memory drifts = [int24(300), 900, 2400];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            vm.expectRevert(VennorHook.PoolNotOpen.selector);
            this.closingPeer(drifts[i], true);
            vm.revertToState(snap);
        }
        _victimReady();
        vm.warp(policy.depositClose + 61);
        PairClearinghouse.Intent memory a = _creationPriceOrder();
        bytes memory consent = signFlow(a, MANAGER_KEY_2);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, consent);
        (bool active,,,) = liquidityHook.orders(1);
        assertFalse(active);
        _exitAll(vault1, investor1);
        _small(true);
        assertTrue(_isOpen(), "the first swap opened trading");
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, consent);
        a.nonce = 2;
        a.validAfter = liquidityHook.openedAt() + 1;
        consent = signFlow(a, MANAGER_KEY_2);
        vm.warp(a.validAfter);
        vm.roll(vm.getBlockNumber() + 1);
        clearing.openFlow(a, consent);
        (active,,,) = liquidityHook.orders(1);
        assertTrue(active, "a FlowIntent starting after the opening rests");
    }
}

/// @dev External-oracle pair (maxSpotDeviation 600). activate() refuses a spot more than
/// maxSpotDeviation from the oracle (the design's decision row for external oracles), and since
/// Amendment 3.2 so does the swap that would open trading: an Active vault is ready only while
/// openable(), which runs the same reference check.
contract RefuteR2OpeningExternalTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }

    /// vault1 is activated at parity; three days later the oracle reads `drift`, vault2 cannot activate
    /// and its holder leaves, and vault1's curator approves again. The pool stays closed while the
    /// oracle is beyond maxSpotDeviation of spot, and opens once it is back inside.
    function reapprovedAfterDrift(int24 drift) external {
        uint256 close = policy.depositClose;
        // vault1's curator consents for the activation second; vault1 opens its range at parity
        _consent(true, close);
        vm.warp(close);
        vault1.activate(1);
        // vault2's curator withholds; three days later the market and the oracle have moved
        vm.warp(close + 3 days);
        vm.roll(vm.getBlockNumber() + 1);
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        refFeed.set(market, marketTick, uint64(vm.getBlockTimestamp()));
        // control: at this drift the mandate refuses an activation, with consent live
        _consent(false, vm.getBlockTimestamp());
        vm.expectRevert(StrategyVault.InvalidReference.selector);
        vault2.activate(1);
        // vault2's only holder leaves in kind; vault1's lapsed consent keeps the pool closed
        _exitAll(vault2, investor2);
        vm.expectRevert(_notOpen());
        _small(true);
        // vault1's curator approves again: the oracle is still beyond the mandate's deviation
        _consent(true, vm.getBlockTimestamp());
        assertFalse(vault1.openable());
        int256 before = _valueAt(vault1, market);
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);
        assertEq(_valueAt(vault1, market), before, "vault1 untouched");
        // the oracle comes back within maxSpotDeviation of spot, and the pool opens
        int24 inside = currentTick + (drift > 0 ? int24(600) : int24(-600));
        refFeed.set(_priceAt(inside), inside, uint64(vm.getBlockTimestamp()));
        _small(true);
        assertTrue(_isOpen());
    }

    function arbTo(int24 marketTick) external returns (int256) {
        return _arbTo(marketTick);
    }

    /// vault2 consents for the longest window at depositClose and is activated at parity; vault1
    /// withholds. 59 minutes later the oracle reads `drift` and vault1's only holder exits.
    function _timedOpening(int24 drift) internal returns (int24 marketTick, int256 before) {
        uint256 close = policy.depositClose;
        vm.warp(close);
        _consent(false, close + vault2.MAX_OPEN_CONSENT());
        vault2.activate(1);
        vm.warp(close + 59 minutes);
        vm.roll(vm.getBlockNumber() + 1);
        marketTick = currentTick + drift;
        refFeed.set(_priceAt(marketTick), marketTick, uint64(vm.getBlockTimestamp()));
        before = _valueAt(vault2, _priceAt(marketTick));
        _exitAll(vault1, investor1);
    }

    /// @notice The timed opening on the external pair is bound by the victim's own oracle. Beyond
    /// maxSpotDeviation (601 and 900 ticks, either way) the arbitrage that would open vault2 reverts
    /// PoolNotOpen and vault2 is untouched. Inside it (600 ticks) the pool opens and vault2 loses
    /// the drift, which the mandate admits as it admits an activation at that distance.
    function test_externalTimedOpeningIsBoundByTheVictimsDeviation() public {
        int24[6] memory drifts = [int24(600), -600, 601, -601, 900, -900];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            (int24 marketTick, int256 before) = _timedOpening(drifts[i]);
            uint256 market = _priceAt(marketTick);
            bool inside = drifts[i] == 600 || drifts[i] == -600;
            console2.log("drift", int256(drifts[i]));
            if (inside) {
                int256 profit = this.arbTo(marketTick);
                int256 change = _valueAt(vault2, market) - before;
                console2.log("  opened; victim vault2 change (token1 atoms)", change);
                console2.log("  victim vault2 change (bps x100)", _bps(change, before));
                console2.log("  arbitrageur profit", profit);
                assertTrue(_isOpen());
                assertLt(change, 0);
            } else {
                vm.expectRevert(_notOpen());
                this.arbTo(marketTick);
                assertFalse(_isOpen());
                assertEq(_valueAt(vault2, market), before, "victim untouched");
                console2.log("  refused PoolNotOpen");
            }
            vm.revertToState(snap);
        }
    }

    /// Inside the mandate: both curators consent for the opening hour, the oracle reads `drift`
    /// at minute 30 and both activate then (|drift| <= 600 passes _loadReference); the first swap
    /// arbitrages the creation price to the market. Round 1 left this unrun.
    function externalInside(int24 drift) external returns (int256 change1, int256 before1, int256 change2) {
        uint256 close = policy.depositClose;
        vm.warp(close + 30 minutes);
        _consent(true, close + 1 hours);
        _consent(false, close + 1 hours);
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        refFeed.set(market, marketTick, uint64(vm.getBlockTimestamp()));
        vault1.activate(1);
        vault2.activate(1);
        before1 = _valueAt(vault1, market);
        int256 before2 = _valueAt(vault2, market);
        _arbTo(marketTick);
        change1 = _valueAt(vault1, market) - before1;
        change2 = _valueAt(vault2, market) - before2;
    }

    function test_held_R2_Opening_externalActivationInsideDeviationCost() public {
        int24[4] memory drifts = [int24(300), 600, -300, -600];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            (int256 c1, int256 b1, int256 c2) = this.externalInside(drifts[i]);
            vm.revertToState(snap);
            console2.log("drift", int256(drifts[i]));
            console2.log("  each vault change (token1 atoms)", c1);
            console2.log("  each vault change (bps x100)", _bps(c1, b1));
            assertApproxEqAbs(c1, c2, 10);
            assertLt(c1, 0);
        }
        vm.warp(policy.depositClose + 30 minutes);
        _consent(true, vm.getBlockTimestamp());
        int24 past = currentTick + 601;
        refFeed.set(_priceAt(past), past, uint64(vm.getBlockTimestamp()));
        vm.expectRevert(StrategyVault.InvalidReference.selector);
        vault1.activate(1);
    }

    /// @notice A lapse and a second approval no longer open vault1 900 to 2,400 ticks from its own
    /// oracle under maxSpotDeviation 600: the opening is checked against the oracle as activation is.
    function test_externalPairDoesNotOpenBeyondMaxSpotDeviation() public {
        int24[4] memory drifts = [int24(900), 2400, -900, -2400];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            this.reapprovedAfterDrift(drifts[i]);
            vm.revertToState(snap);
        }
    }
}

/// @dev Hook-referenced pair. vault1 is the only Active vault after vault2's holder leaves. Since
/// Amendment 3.2 a paused Active vault is not openable, so its pause keeps the pool closed. Since
/// Amendment 4.2 expiry does too: approveOpen reverts MandateExpired after it and openable() is
/// false, so an expired Active vault keeps the pool closed until its last share exits.
contract RefuteR2OpeningPausedExpiredTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function arbTo(int24 marketTick) external returns (int256) {
        return _arbTo(marketTick);
    }

    function _soleActiveVault1() internal {
        uint256 close = policy.depositClose;
        _consent(true, close);
        vm.warp(close);
        vault1.activate(1);
        _exitAll(vault2, investor2);
        vm.warp(close + 1);
        vm.expectRevert(_notOpen());
        _small(true);
    }

    /// A paused vault keeps the pool closed with live consent; once unpaused, the same consent
    /// opens it. Past its expiry the curator can no longer consent, and unpausing does not open it.
    function test_aPausedVaultKeepsThePoolClosed() public {
        _soleActiveVault1();
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        int24 marketTick = currentTick + 2400;
        uint256 market = _priceAt(marketTick);
        int256 before = _valueAt(vault1, market);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        assertFalse(vault1.openable());
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);
        assertEq(_valueAt(vault1, market), before, "vault1 untouched");

        uint256 snap = vm.snapshotState();
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(false);
        _small(true);
        assertTrue(_isOpen(), "unpaused, the same consent opens the pool");
        vm.revertToState(snap);

        vm.warp(uint256(policy.expiry) + 1 days);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(uint48(vm.getBlockTimestamp()));
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(false);
        assertFalse(vault1.openable());
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);
        assertEq(_valueAt(vault1, market), before, "vault1 untouched past expiry");
    }

    /// Amendment 4.2: past its expiry, when every management action is refused, approveOpen is
    /// refused too and the expired Active vault is not openable, so the pool stays closed at the
    /// frozen price. A consent given before the expiry and still live after it does not open it.
    function test_expiryEndsConsentAndThePoolStaysClosed() public {
        _soleActiveVault1();
        int24 marketTick = currentTick + 2400;
        uint256 market = _priceAt(marketTick);
        int256 before = _valueAt(vault1, market);

        // a consent given half an hour before the expiry, live until half an hour after it
        vm.warp(uint256(policy.expiry) - 30 minutes);
        vm.roll(vm.getBlockNumber() + 1);
        _consent(true, uint256(policy.expiry) + 30 minutes);
        assertTrue(vault1.openable(), "openable before the expiry");
        vm.warp(uint256(policy.expiry) + 1);
        vm.roll(vm.getBlockNumber() + 1);
        assertGe(vault1.openConsentUntil(), vm.getBlockTimestamp(), "the consent is still live");
        assertFalse(vault1.openable(), "but the expired vault is not openable");
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);

        vm.warp(uint256(policy.expiry) + 1 days);
        vm.roll(vm.getBlockNumber() + 1);
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        clearing.openFlow(a, sig);
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(uint48(vm.getBlockTimestamp()));
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(0);
        assertFalse(vault1.openable());
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);
        assertFalse(_isOpen());
        assertEq(_valueAt(vault1, market), before, "vault1 untouched");
        assertEq(vault1.remainingBudgetQuote(), policy.sessionBudgetQuote);
    }
}

/// @dev vault1's curator is the repository's own ERC-1271 curator wallet (test/ContractCurator.t.sol):
/// it validates the curator key's signatures and has no other function. Every curator power the
/// vault needed before round 2 went through a signature (intents) or through anyone (activate).
/// Opening consent is the first that needs a call from the curator address itself. No prank as
/// the wallet is used here: the fixture of this file never gives vault1 consent, which is the
/// state such a wallet can never leave.
contract RefuteR2OpeningSignerCuratorTest is OpeningFixture {
    ContractCuratorWallet internal wallet;

    function setUp() public override {
        wallet = new ContractCuratorWallet(vm.addr(MANAGER_KEY_1));
        super.setUp();
    }

    function curatorAddress(bool first) internal view override returns (address) {
        return first ? address(wallet) : super.curatorAddress(false);
    }

    function test_statedLimit_R2_signatureOnlyCuratorCanNeverOpen() public {
        assertEq(vault1.curator(), address(wallet));
        // the wallet speaks for the curator key by signature
        bytes32 digest = keccak256("any digest");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MANAGER_KEY_1, digest);
        assertEq(wallet.isValidSignature(digest, abi.encodePacked(r, s, v)), IERC1271.isValidSignature.selector);
        // but cannot make the call approveOpen requires
        (bool ok,) = address(wallet).call(abi.encodeCall(StrategyVault.approveOpen, (type(uint48).max)));
        assertFalse(ok, "the wallet has no way to call the vault");
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.approveOpen(type(uint48).max);
        assertEq(vault1.openConsentUntil(), 0);

        // the peer, an EOA curator, consents and opens its range
        vm.warp(policy.depositClose);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        vault2.activate(1);

        // vault1 can never activate, at any time up to its expiry
        uint256[3] memory times = [uint256(policy.depositClose), uint256(policy.depositClose) + 3 days, uint256(policy.expiry)];
        for (uint256 i; i < times.length; ++i) {
            vm.warp(times[i]);
            vm.expectRevert(StrategyVault.OpenNotApproved.selector);
            vault1.activate(1);
        }
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Setup));

        // and the pool stays closed for the whole mandate: the peer earns nothing for 7 days
        vm.expectRevert(_notOpen());
        _small(true);
        // past the expiry vault1 is expired in Setup, but vault2 is an expired Active vault, whose
        // curator can no longer consent (Amendment 4.2): the pool stays closed
        vm.warp(uint256(policy.expiry) + 1);
        vm.prank(curatorAddress(false));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault2.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        vm.expectRevert(_notOpen());
        _small(true);
        assertFalse(_isOpen(), "never opens");

        // vault1's holders still leave in kind, with exactly what they deposited
        (uint256 a0, uint256 a1) = _exitAll(vault1, investor1);
        assertEq(a0, 20 ether);
        assertEq(a1, 40_000e6);
    }
}

/// @dev Attempts against the opening rule that did not break it (hook-referenced pair).
contract RefuteR2OpeningHeldTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function _bothActive(uint256 until1, uint256 until2) internal {
        vm.warp(policy.depositClose);
        _consent(true, until1);
        _consent(false, until2);
        vault1.activate(1);
        vault2.activate(1);
    }

    /// The victim's only defence against a timed opening is to revoke first; it works, and a
    /// revoke after the opening changes nothing.
    function test_held_R2_Opening_victimRevokeBeforeTheTimedOpenStopsIt() public {
        uint256 close = policy.depositClose;
        vm.warp(close);
        _consent(false, close + 1 hours);
        vault2.activate(1);
        vm.warp(close + 58 minutes);
        _consent(false, 0);
        vm.warp(close + 59 minutes);
        vm.roll(vm.getBlockNumber() + 1);
        int24 marketTick = currentTick + 900;
        int256 before = _valueAt(vault2, _priceAt(marketTick));
        _exitAll(vault1, investor1);
        vm.expectRevert(_notOpen());
        this.arbTo(marketTick);
        assertEq(_valueAt(vault2, _priceAt(marketTick)), before, "victim untouched");

        _consent(false, vm.getBlockTimestamp());
        this.arbTo(marketTick);
        assertTrue(_isOpen());
        _consent(false, 0);
        _small(true);
        assertTrue(_isOpen(), "a revoke after the opening changes nothing");
    }

    function arbTo(int24 marketTick) external returns (int256) {
        return _arbTo(marketTick);
    }

    function smallSwap(bool zeroForOne) external {
        _small(zeroForOne);
    }

    /// The trading gate's boundary second: open at validUntil, closed at +1. activate's own boundary
    /// is pinned by the builders' test_activateNeedsTheCuratorsLiveConsent.
    function test_held_R2_Opening_latchBoundarySecond() public {
        uint256 until = uint256(policy.depositClose) + 100;
        _bothActive(uint256(policy.depositClose) + 1 hours, until);
        vm.warp(until);
        uint256 snap = vm.snapshotState();
        _small(true);
        assertTrue(_isOpen());
        vm.revertToState(snap);
        vm.warp(until + 1);
        vm.expectRevert(_notOpen());
        _small(true);
        _consent(false, until + 1);
        _small(true);
        assertTrue(_isOpen());
    }

    /// A vault activated in its expiry second is Active, not "expired in Setup": past expiry it
    /// blocks, and since Amendment 4.2 neither curator can approve again, so the pool stays closed.
    function test_held_R2_Opening_activationInTheExpirySecond() public {
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        vm.warp(policy.expiry);
        _consent(false, policy.expiry);
        vault2.activate(1);
        vm.warp(uint256(policy.expiry) + 1);
        vm.prank(curatorAddress(true));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault1.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        vm.expectRevert(_notOpen());
        _small(true);
        vm.expectRevert(StrategyVault.InvalidState.selector);
        vault2.activate(1);
        vm.prank(curatorAddress(false));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        vault2.approveOpen(uint48(vm.getBlockTimestamp()));
        vm.expectRevert(_notOpen());
        _small(true);
        assertFalse(_isOpen());
    }

    /// The only other writer of the mark is beforeInitialize, which runs before PoolManager's
    /// already-initialised check; the revert undoes it.
    function test_held_R2_Opening_secondInitializeCannotResetTheLatch() public {
        _bothActive(uint256(policy.depositClose) + 1 hours, uint256(policy.depositClose) + 1 hours);
        _small(true);
        assertTrue(_isOpen());
        (int24 tick, uint48 at, uint48 blockNumber,) = liquidityHook.mark();
        vm.expectRevert();
        core.initialize(pool, initialSqrtPrice);
        (int24 tick2, uint48 at2, uint48 blockNumber2, bool open) = liquidityHook.mark();
        assertTrue(open);
        assertEq(tick2, tick);
        assertEq(at2, at);
        assertEq(blockNumber2, blockNumber);
    }

    /// Held closed past both mandates, both paused: every holder still exits in kind, in part
    /// and in full. No flow can rest while the pool is closed (Amendment 3.2).
    function test_held_R2_Opening_exitsInKindWhileHeldClosedPastExpiry() public {
        _bothActive(policy.depositClose, policy.depositClose + 1 hours);
        vm.warp(policy.depositClose + 61);
        (uint256 p0,,) = liquidityHook.read();
        PairClearinghouse.Intent memory a = intent(false, true, 4 ether, FullMath.mulDivRoundingUp(4 ether, p0, 1e18));
        a.minPriceWad = p0 * 999 / 1000;
        a.maxPriceWad = p0 * 1001 / 1000;
        a.deadline = uint64(policy.expiry);
        bytes memory consent = signFlow(a, MANAGER_KEY_2);
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, consent);
        vm.prank(curatorAddress(true));
        vault1.setManagementPaused(true);
        vm.prank(curatorAddress(false));
        vault2.setManagementPaused(true);
        vm.warp(uint256(policy.expiry) + 30 days);
        vm.roll(vm.getBlockNumber() + 1);
        vm.expectRevert(_notOpen());
        _small(false);

        vm.startPrank(investor2);
        (uint256 h0, uint256 h1) = vault2.exit(vault2.balanceOf(investor2) / 2, investor2, 0, 0);
        vm.stopPrank();
        assertGt(h0, 0);
        assertGt(h1, 0);
        (uint256 b0, uint256 b1) = _exitAll(vault2, investor2);
        assertGt(b0 + b1, 0);
        (uint256 d0, uint256 d1) = _exitAll(vault1, investor1);
        assertGt(d0 + d1, 0);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Closed));
        console2.log("vault2 holder got token0", h0 + b0);
        console2.log("vault2 holder got token1", h1 + b1);
        console2.log("vault1 holder got token0", d0);
        console2.log("vault1 holder got token1", d1);
    }
}

/// @dev Random orderings of approve, revoke, activate, partial and full exit, pause, time and
/// swap for both vaults, against a model of spec 2.3 built only from the operations the test
/// performed. Checks: approveOpen accepts a window exactly when it ends at most MAX_OPEN_CONSENT
/// from now; a swap reverts PoolNotOpen exactly when the model says a vault is not ready (an
/// Active vault is ready while its consent is live and it is not paused); an activation succeeds
/// exactly when its consent is live (and never after opening); the latch never reverts; exits
/// never fail.
contract RefuteR2OpeningOrderingTest is OpeningFixture {
    struct Model {
        bool active;
        bool closed;
        bool paused;
        uint256 consentUntil;
    }

    Model[2] internal m;
    bool internal latched;
    uint256 internal swaps;
    uint256 internal opened;

    function smallSwap(bool zeroForOne) external {
        _small(zeroForOne);
    }

    function _ready(uint256 i) internal view returns (bool) {
        if (m[i].closed) return true;
        if (!m[i].active) return vm.getBlockTimestamp() > policy.expiry;
        return vm.getBlockTimestamp() <= m[i].consentUntil && !m[i].paused && vm.getBlockTimestamp() <= policy.expiry;
    }

    function testFuzz_held_R2_Opening_gateFollowsTheConsentRule(uint256 seed) public {
        _run(seed);
    }

    /// Coverage of the fuzz above over 300 fixed seeds: how many runs opened trading, and how
    /// many swaps the gate refused.
    function test_held_R2_Opening_orderingCoverage() public {
        uint256 runsOpened;
        uint256 totalSwaps;
        uint256 totalRefused;
        uint256 openedViaClosed;
        uint256 openedViaExpired;
        uint256 openedBothActive_;
        uint256 totalBoundRefused;
        for (uint256 seed; seed < 300; ++seed) {
            uint256 snap = vm.snapshotState();
            (uint256 s, uint256 o, uint256 n, uint256 c, uint256 e, uint256 b, uint256 bound) = this.runSeed(seed);
            openedBothActive_ += b;
            totalBoundRefused += bound;
            vm.revertToState(snap);
            totalSwaps += s;
            runsOpened += o;
            totalRefused += n;
            openedViaClosed += c;
            openedViaExpired += e;
        }
        console2.log("runs", uint256(300));
        console2.log("runs in which a swap opened trading", runsOpened);
        console2.log("  of which with a Closed vault", openedViaClosed);
        console2.log("  of which with a vault expired in Setup", openedViaExpired);
        console2.log("  of which with both vaults Active on live consent", openedBothActive_);
        console2.log("swaps attempted", totalSwaps);
        console2.log("swaps refused PoolNotOpen", totalRefused);
        console2.log("approvals refused beyond MAX_OPEN_CONSENT", totalBoundRefused);
        assertGt(runsOpened, 0);
        assertGt(totalRefused, 0);
        assertGt(totalBoundRefused, 0);
    }

    function runSeed(uint256 seed)
        external
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256)
    {
        _run(seed);
        return (swaps, opened, refused, openedClosed, openedExpired, openedBothActive, boundRefused);
    }

    uint256 internal refused;
    uint256 internal boundRefused;
    uint256 internal openedClosed;
    uint256 internal openedExpired;
    uint256 internal openedBothActive;

    function _run(uint256 seed) internal {
        for (uint256 s; s < 28; ++s) {
            _step(uint256(keccak256(abi.encode(seed, s))));
            bool open = _isOpen();
            if (latched) assertTrue(open, "the latch never reverts");
            latched = open;
            for (uint256 i; i < 2; ++i) {
                uint8 phase = uint8(_vault(i == 0).phase());
                assertEq(phase, m[i].closed ? 2 : m[i].active ? 1 : 0, "phase follows the model");
            }
        }
    }

    function _step(uint256 r) internal {
        uint256 roll = r % 100;
        // approve 22, revoke 5, activate 20, exit half 5, exit all 3, pause 5, time 15, swap 25
        uint256 op = roll < 22 ? 0 : roll < 27 ? 1 : roll < 47 ? 2 : roll < 52 ? 4 : roll < 55 ? 5 : roll < 60 ? 6
            : roll < 75 ? 7 : 9;
        uint256 i = (r >> 8) & 1;
        bool first = i == 0;
        StrategyVault v = _vault(first);
        address holder = first ? investor1 : investor2;
        uint256 t = vm.getBlockTimestamp();
        if (op == 0) {
            uint256[5] memory k = [uint256(0), 1, 60, 3600, 30 days];
            uint256 until = t + k[(r >> 16) % 5];
            vm.prank(curatorAddress(first));
            try v.approveOpen(uint48(until)) {
                assertLe(t, policy.expiry, "consent after the expiry");
                assertLe(until, t + v.MAX_OPEN_CONSENT(), "consent beyond MAX_OPEN_CONSENT");
                m[i].consentUntil = until;
            } catch (bytes memory err) {
                if (t > policy.expiry) {
                    assertEq(err, abi.encodeWithSelector(StrategyVault.MandateExpired.selector));
                    return;
                }
                assertGt(until, t + 1 hours, "refused inside MAX_OPEN_CONSENT");
                assertEq(err, abi.encodeWithSelector(StrategyVault.InvalidState.selector));
                boundRefused++;
            }
        } else if (op == 1) {
            if (t > policy.expiry) {
                vm.prank(curatorAddress(first));
                vm.expectRevert(StrategyVault.MandateExpired.selector);
                v.approveOpen(0);
                return;
            }
            _consent(first, 0);
            m[i].consentUntil = 0;
        } else if (op == 2 || op == 3) {
            bool expectOk = !m[i].active && !m[i].closed && !m[i].paused && t >= policy.depositClose
                && t <= policy.expiry && t <= m[i].consentUntil;
            bool wasOpen = _isOpen();
            try v.activate(1) {
                assertTrue(expectOk, "activated outside the consent rule");
                assertFalse(wasOpen, "activated after trading opened");
                m[i].active = true;
            } catch {
                assertFalse(expectOk, "refused inside the consent rule");
            }
        } else if (op == 4) {
            if (m[i].closed) return;
            vm.startPrank(holder);
            v.exit(v.balanceOf(holder) / 2, holder, 0, 0);
            vm.stopPrank();
        } else if (op == 5) {
            if (m[i].closed) return;
            _exitAll(v, holder);
            m[i].closed = true;
        } else if (op == 6) {
            m[i].paused = !m[i].paused;
            vm.prank(curatorAddress(first));
            v.setManagementPaused(m[i].paused);
        } else if (op == 7 || op == 8) {
            uint256[6] memory w = [uint256(1), 11, 61, 3601, 2 days, 7 days];
            vm.warp(t + w[(r >> 16) % 6]);
            vm.roll(vm.getBlockNumber() + 1);
        } else {
            bool expected = latched || (_ready(0) && _ready(1));
            bool zeroForOne = (r >> 24) & 1 == 0;
            swaps++;
            try this.smallSwap(zeroForOne) {
                assertTrue(expected, "a swap ran against the consent rule");
                if (!latched) {
                    opened++;
                    if (m[0].closed || m[1].closed) openedClosed++;
                    if ((!m[0].active && !m[0].closed) || (!m[1].active && !m[1].closed)) openedExpired++;
                    if (m[0].active && !m[0].closed && m[1].active && !m[1].closed) openedBothActive++;
                }
            } catch (bytes memory err) {
                bool notOpen = keccak256(err) == keccak256(_notOpen());
                assertEq(notOpen, !expected, "PoolNotOpen exactly when the rule says not ready");
                if (notOpen) refused++;
            }
        }
    }
}
