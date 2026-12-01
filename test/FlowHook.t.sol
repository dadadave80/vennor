// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {SelfReferenceFixture} from "test/Flow.t.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {GasAcceptance} from "test/helpers/GasAcceptance.sol";

function hookError(address hook, bytes4 callback, bytes4 reason) pure returns (bytes memory) {
    return abi.encodeWithSelector(
        CustomRevert.WrappedError.selector,
        hook,
        callback,
        abi.encodeWithSelector(reason),
        abi.encodeWithSelector(Hooks.HookCallFailed.selector)
    );
}

/// @dev Trading gate on the external-oracle fixture with nothing activated.
contract FlowGateTest is NativeFixture {
    using PoolIdLibrary for PoolKey;

    PoolSwapTest internal router;

    event TradingOpened(bytes32 indexed poolId);

    function setUp() public override {
        _setUpSeeded();
        vm.warp(vm.getBlockTimestamp() + 11);
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
    }

    /// @dev vault2's mandate expires a day before vault1's, so that vault2 can expire in Setup while
    /// vault1's mandate still runs: an expired Active vault never opens the pool (Amendment 4.2).
    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        if (!first) m.expiry = policy.expiry - 1 days;
    }

    function _swap() internal {
        router.swap(
            pool,
            SwapParams(true, -0.01 ether, TickMath.MIN_SQRT_PRICE + 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _expectNotOpen() internal {
        vm.expectRevert(hookError(address(liquidityHook), IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector));
        _swap();
    }

    function _open() internal view returns (bool tradingOpen) {
        (,,, tradingOpen) = liquidityHook.mark();
    }

    function test_flagsMatchPermissionsAndAddress() public view {
        assertEq(VENNOR_HOOK_FLAGS, 0x2AC8);
        assertEq(uint160(address(liquidityHook)) & Hooks.ALL_HOOK_MASK, VENNOR_HOOK_FLAGS);
        Hooks.Permissions memory p = liquidityHook.getHookPermissions();
        uint160 bits = (p.beforeInitialize ? Hooks.BEFORE_INITIALIZE_FLAG : 0)
            | (p.afterInitialize ? Hooks.AFTER_INITIALIZE_FLAG : 0)
            | (p.beforeAddLiquidity ? Hooks.BEFORE_ADD_LIQUIDITY_FLAG : 0)
            | (p.afterAddLiquidity ? Hooks.AFTER_ADD_LIQUIDITY_FLAG : 0)
            | (p.beforeRemoveLiquidity ? Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG : 0)
            | (p.afterRemoveLiquidity ? Hooks.AFTER_REMOVE_LIQUIDITY_FLAG : 0)
            | (p.beforeSwap ? Hooks.BEFORE_SWAP_FLAG : 0) | (p.afterSwap ? Hooks.AFTER_SWAP_FLAG : 0)
            | (p.beforeDonate ? Hooks.BEFORE_DONATE_FLAG : 0) | (p.afterDonate ? Hooks.AFTER_DONATE_FLAG : 0)
            | (p.beforeSwapReturnDelta ? Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG : 0)
            | (p.afterSwapReturnDelta ? Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG : 0)
            | (p.afterAddLiquidityReturnDelta ? Hooks.AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG : 0)
            | (p.afterRemoveLiquidityReturnDelta ? Hooks.AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG : 0);
        assertEq(bits, VENNOR_HOOK_FLAGS);
    }

    function test_swapRevertsPoolNotOpenWithNoVaultActive() public {
        _expectNotOpen();
    }

    function test_swapRevertsPoolNotOpenWithOneVaultActive() public {
        consentAndActivate(vm, vault1);
        _expectNotOpen();
        assertFalse(_open());
    }

    function test_tradingOpensLazilyWhenBothActive() public {
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        assertFalse(_open(), "latched by the first swap, not by activation");
        vm.expectEmit(true, false, false, false, address(liquidityHook));
        emit TradingOpened(PoolId.unwrap(pool.toId()));
        _swap();
        assertTrue(_open());
        vm.recordLogs();
        _swap();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != VennorHook.TradingOpened.selector, "opened once");
        }
    }

    function test_tradingOpensWhenPeerClosed() public {
        consentAndActivate(vm, vault1);
        vm.startPrank(investor2);
        vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
        vm.stopPrank();
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Closed));
        _swap();
        assertTrue(_open());
    }

    function test_tradingOpensWhenPeerExpiredInSetup() public {
        consentAndActivate(vm, vault1);
        uint256 peerExpiry = vault2.mandate().expiry;
        vm.warp(peerExpiry);
        _expectNotOpen();
        vm.warp(peerExpiry + 1);
        renewConsent(vm, vault1);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        _swap();
        assertTrue(_open());
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Setup));
    }

    function test_pausedPeerInSetupDoesNotOpenTrading() public {
        consentAndActivate(vm, vault1);
        vm.prank(vm.addr(MANAGER_KEY_2));
        vault2.setManagementPaused(true);
        _expectNotOpen();
        vm.warp(vm.getBlockTimestamp() + 3 days);
        _expectNotOpen();
    }

    // ------------------------------------------------------- opening consent

    event OpenApproved(uint48 validUntil);

    function _consent(StrategyVault v, bool first, uint256 validUntil) internal {
        vm.prank(vm.addr(first ? MANAGER_KEY_1 : MANAGER_KEY_2));
        v.approveOpen(uint48(validUntil));
    }

    /// @dev Only the curator consents; activate needs consent that is live at the call, up to and
    /// including its last second, and stays callable by anyone.
    function test_activateNeedsTheCuratorsLiveConsent() public {
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.approveOpen(type(uint48).max);
        vm.prank(vm.addr(MANAGER_KEY_2));
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.approveOpen(type(uint48).max);

        vm.expectEmit(true, true, true, true, address(vault1));
        emit OpenApproved(0);
        _consent(vault1, true, 0);
        assertEq(vault1.openConsentUntil(), 0);
        vm.expectRevert(StrategyVault.OpenNotApproved.selector);
        vault1.activate(1);

        uint256 until = vm.getBlockTimestamp() + 100;
        _consent(vault1, true, until);
        assertEq(vault1.openConsentUntil(), until);
        uint256 snap = vm.snapshotState();
        vm.warp(until + 1);
        vm.expectRevert(StrategyVault.OpenNotApproved.selector);
        vault1.activate(1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Setup));
        vm.revertToState(snap);
        vm.warp(until);
        vm.prank(address(0xD00D));
        vault1.activate(1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Active), "anyone activates while consent is live");
    }

    /// @dev Cross-vault: A consents and activates, A's consent lapses, B consents and activates.
    /// Both are Active, yet the pool stays closed until A's curator approves again.
    function test_activeVaultWithLapsedConsentKeepsThePoolClosedUntilItsCuratorApprovesAgain() public {
        uint256 t = vm.getBlockTimestamp();
        _consent(vault1, true, t + 100);
        vault1.activate(1);
        vm.warp(t + 101);
        _consent(vault2, false, t + 1000);
        vault2.activate(1);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Active));
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Active));
        _expectNotOpen();
        assertFalse(_open());
        _consent(vault1, true, t + 1000);
        vm.expectEmit(true, false, false, false, address(liquidityHook));
        emit TradingOpened(PoolId.unwrap(pool.toId()));
        _swap();
        assertTrue(_open());
    }

    /// @dev The only way out of Active other than a fresh consent is the last share leaving: exit
    /// sets Closed, and a Closed vault is ready.
    function test_activeVaultWithLapsedConsentKeepsThePoolClosedUntilItsLastShareExits() public {
        uint256 t = vm.getBlockTimestamp();
        _consent(vault1, true, t + 100);
        vault1.activate(1);
        consentAndActivate(vm, vault2);
        vm.warp(t + 101);
        _expectNotOpen();
        vm.warp(t + 3 days);
        _expectNotOpen();
        vm.startPrank(investor1);
        vault1.exit(vault1.balanceOf(investor1) / 2, investor1, 0, 0);
        vm.stopPrank();
        _expectNotOpen();
        vm.startPrank(investor1);
        vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        renewConsent(vm, vault2);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        _swap();
        assertTrue(_open());
    }

    /// @dev A revoke after activation and before the first swap keeps the pool closed; once a
    /// swap has opened trading the latch holds whatever happens to consent afterwards.
    function test_revokedConsentBeforeTheFirstSwapKeepsThePoolClosed() public {
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        _consent(vault2, false, 0);
        _expectNotOpen();
        assertFalse(_open());
        _consent(vault2, false, vm.getBlockTimestamp() + 1 hours);
        _swap();
        assertTrue(_open());
        _consent(vault1, true, 0);
        _consent(vault2, false, 0);
        _swap();
        assertTrue(_open(), "the latch is not undone by a later revoke");
    }

    function test_externalOraclePairIsNotGuarded() public {
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        router.swap(
            pool,
            SwapParams(false, -1_000_000e6, TickMath.getSqrtPriceAtTick(center + 6000)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        assertEq(StateLibrary.getLiquidity(core, pool.toId()), 0, "an external-oracle pair may run out of range");
    }
}

/// @dev The activation sandwich from the fill spike, run against the hook.
abstract contract ActivationSandwich is Test {
    using PoolIdLibrary for PoolKey;

    address internal constant MALLORY = address(0xBAD);
    PoolSwapTest internal attackRouter;

    struct Ctx {
        PoolManager core;
        PoolKey pool;
        NativeTestToken coin0;
        NativeTestToken coin1;
        StrategyVault first;
        StrategyVault second;
        uint256 quote;
        uint160 startSqrtPrice;
        int24 startTick;
    }

    struct Result {
        int256 attackerPnl;
        uint256 victimBefore;
        uint256 victimAfter;
    }

    struct Sweep {
        uint256 attempts;
        int256 bestPnl;
        uint256 refusals;
        bytes4 reason;
    }

    function _ctx() internal view virtual returns (Ctx memory);

    function _arm() internal {
        Ctx memory c = _ctx();
        attackRouter = new PoolSwapTest(c.core);
        c.coin0.mint(MALLORY, 1e30);
        c.coin1.mint(MALLORY, 1e30);
        vm.startPrank(MALLORY);
        c.coin0.approve(address(attackRouter), type(uint256).max);
        c.coin1.approve(address(attackRouter), type(uint256).max);
        vm.stopPrank();
    }

    function _moveTo(Ctx memory c, uint160 target) internal {
        (uint160 spot,,,) = StateLibrary.getSlot0(c.core, c.pool.toId());
        if (spot == target) return;
        vm.prank(MALLORY);
        attackRouter.swap(
            c.pool, SwapParams(target < spot, -int256(1e27), target), PoolSwapTest.TestSettings(false, false), ""
        );
    }

    function _value(Ctx memory c, StrategyVault v) internal view returns (uint256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return a0 * c.quote / 1e18 + a1;
    }

    function attackExternal(int24 pushTicks, bool victimIsSecond) external returns (Result memory r) {
        Ctx memory c = _ctx();
        StrategyVault victim = victimIsSecond ? c.second : c.first;
        if (victimIsSecond) consentAndActivate(vm, c.first);
        renewConsent(vm, victim);
        int256 m0 = int256(c.coin0.balanceOf(MALLORY));
        int256 m1 = int256(c.coin1.balanceOf(MALLORY));
        r.victimBefore = _value(c, victim);
        _moveTo(c, TickMath.getSqrtPriceAtTick(c.startTick + pushTicks));
        vm.prank(MALLORY);
        victim.activate(1);
        _moveTo(c, c.startSqrtPrice);
        m0 = int256(c.coin0.balanceOf(MALLORY)) - m0;
        m1 = int256(c.coin1.balanceOf(MALLORY)) - m1;
        r.attackerPnl = m1 + m0 * int256(c.quote) / 1e18;
        r.victimAfter = _value(c, victim);
    }

    function _sweep(bool victimIsSecond) internal returns (Sweep memory s) {
        for (int24 push = -600; push <= 600; push += 60) {
            if (push == 0) continue;
            uint256 snap = vm.snapshotState();
            try this.attackExternal(push, victimIsSecond) returns (Result memory r) {
                ++s.attempts;
                if (r.attackerPnl > s.bestPnl) s.bestPnl = r.attackerPnl;
            } catch (bytes memory err) {
                ++s.refusals;
                bytes4 reason;
                if (err.length >= 0xc4) {
                    assembly ("memory-safe") {
                        reason := mload(add(err, 0xc4))
                    }
                }
                if (s.reason == bytes4(0)) s.reason = reason;
                else if (s.reason != reason) s.reason = bytes4(0xffffffff);
            }
            vm.revertToState(snap);
        }
    }
}

contract FlowActivationSandwichTest is NativeFixture, ActivationSandwich {
    function setUp() public override {
        _setUpSeeded();
        vm.warp(vm.getBlockTimestamp() + 11);
        _arm();
    }

    function _ctx() internal view override returns (Ctx memory) {
        return Ctx(core, pool, coin0, coin1, vault1, vault2, QUOTE, initialSqrtPrice, currentTick);
    }

    function test_firstActivationSandwichNoLongerExtracts() public {
        Sweep memory s = _sweep(false);
        assertEq(s.attempts, 0, "no push got as far as activate()");
        assertEq(s.refusals, 20);
        assertEq(s.reason, VennorHook.PoolNotOpen.selector, "every push refused by the trading gate");
        assertEq(s.bestPnl, 0);
    }

    function test_secondActivationSandwichNoLongerExtracts() public {
        Sweep memory s = _sweep(true);
        assertEq(s.attempts, 0, "no push got as far as activate()");
        assertEq(s.refusals, 20);
        assertEq(s.reason, VennorHook.PoolNotOpen.selector, "every push refused by the trading gate");
        assertEq(s.bestPnl, 0);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        _moveTo(_ctx(), TickMath.getSqrtPriceAtTick(currentTick + 60));
    }
}

/// @dev Registration-only stand-in, so read() can be checked at any initial price.
contract RegistrationStub {
    using PoolIdLibrary for PoolKey;

    PoolKey internal key;
    address internal manager;

    constructor(address manager_, PoolKey memory key_) {
        manager = manager_;
        key = key_;
    }

    function poolKey() external view returns (PoolKey memory) {
        return key;
    }

    function poolManager() external view returns (address) {
        return manager;
    }

    function poolId() external view returns (bytes32) {
        return PoolId.unwrap(key.toId());
    }

    function curator() external pure returns (address) {
        return address(1);
    }

    function clearinghouse() external pure returns (address) {
        return address(2);
    }

    function oracle() external view returns (address) {
        return address(key.hooks);
    }

    function phase() external pure returns (VennorTypes.Phase) {
        return VennorTypes.Phase.Setup;
    }
}

/// @dev Hook-referenced pair with helpers that rest orders directly, as a vault's openFlow does.
abstract contract FlowHookBase is SelfReferenceFixture, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    uint256 internal constant WAD = 1e18;

    function _activateBoth() internal {
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(vm.getBlockTimestamp() + 61);
        _openTrading();
    }

    function _next(uint256 secs) internal {
        vm.warp(vm.getBlockTimestamp() + secs);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _spot() internal view returns (uint160 sqrtPrice, int24 tick) {
        (sqrtPrice, tick,,) = core.getSlot0(pool.toId());
    }

    function _priceWad(uint160 s) internal pure returns (uint256) {
        return FullMath.mulDiv(s, uint256(s) * WAD, 1 << 192);
    }

    function _pushParams(int24 toTick) internal view returns (SwapParams memory) {
        (, int24 tick) = _spot();
        bool down = toTick < tick;
        return SwapParams(down, down ? -int256(1000 ether) : -int256(1_000_000e6), TickMath.getSqrtPriceAtTick(toTick));
    }

    function _push(int24 toTick) internal {
        router.swap(pool, _pushParams(toTick), PoolSwapTest.TestSettings(false, false), "");
    }

    function _pushReverts(int24 toTick, bytes memory err) internal {
        SwapParams memory p = _pushParams(toTick);
        vm.expectRevert(err);
        router.swap(pool, p, PoolSwapTest.TestSettings(false, false), "");
    }

    function _swapExact(bool zeroForOne, int256 amount) internal returns (BalanceDelta) {
        return router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function trySwap(bool zeroForOne, int256 amount) external returns (BalanceDelta) {
        return _swapExact(zeroForOne, amount);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    function _id(bool zero) internal view returns (uint256) {
        return uint160(address(zero ? coin0 : coin1));
    }

    /// @dev Escrows claims for a registered vault and rests an order with the hook, as openFlow does.
    function _post(StrategyVault v, bool sell0, uint256 amount, uint256 limit, uint64 deadline) internal {
        Currency c = sell0 ? pool.currency0 : pool.currency1;
        NativeTestToken(Currency.unwrap(c)).mint(address(this), amount);
        core.unlock(abi.encode(address(v), c, amount));
        vm.startPrank(address(v));
        core.approve(
            address(liquidityHook), _id(sell0), core.allowance(address(v), address(liquidityHook), _id(sell0)) + amount
        );
        liquidityHook.postOrder(sell0, limit, deadline);
        vm.stopPrank();
    }

    function _claims(StrategyVault v) internal view returns (uint256 c0, uint256 c1) {
        c0 = core.balanceOf(address(v), _id(true));
        c1 = core.balanceOf(address(v), _id(false));
    }

    function _order(uint256 i) internal view returns (bool active) {
        (active,,,) = liquidityHook.orders(i);
    }

    function _mark() internal view returns (int24 tick, uint48 observedAt, uint48 blockNumber, bool open) {
        (tick, observedAt, blockNumber, open) = liquidityHook.mark();
    }

    /// @dev Set before a crossing set-up to seed both vaults' token1 claim slot on the way.
    bool internal seedFirst;

    /// @dev Opens and at once closes a minimal flow selling token0 for each vault. Each vault
    /// keeps one seeded token1 claim (Amendment 2.2), so later fills of a token0 order mint
    /// into a slot that already exists.
    function _seedBuySlots(uint256 nonce) internal {
        _next(61);
        (uint256 price,,) = liquidityHook.read();
        for (uint256 i; i < 2; ++i) {
            bool first = i == 0;
            StrategyVault v = first ? vault1 : vault2;
            PairClearinghouse.Intent memory a = intent(first, true, 1e9, 1);
            a.nonce = nonce;
            a.minPriceWad = price * 999 / 1000;
            a.maxPriceWad = price * 1001 / 1000 + 1;
            a.validAfter = uint64(vm.getBlockTimestamp());
            a.deadline = uint64(vm.getBlockTimestamp() + 600);
            clearing.openFlow(a, signFlow(a, first ? MANAGER_KEY_1 : MANAGER_KEY_2));
            vm.prank(curatorAddress(first));
            v.closeFlow();
            (, uint256 c1) = _claims(v);
            assertEq(c1, 1, "one seeded token1 claim");
        }
    }
}

/// @dev Reference, guard, fill gating and rounding on the hook-referenced pair.
contract FlowHookTest is FlowHookBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    // ---------------------------------------------------------------- guard

    function test_swapEndingWithoutInRangeLiquidityReverts() public {
        _activateBoth();
        bytes memory exhausted =
            hookError(address(liquidityHook), IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector);
        _pushReverts(center + 1200, exhausted);
        _pushReverts(center - 1201, exhausted);
        _push(center + 1199);
        assertGt(core.getLiquidity(pool.toId()), 0);
    }

    function test_swapFromEmptyTicksIntoRangeSucceeds() public {
        _strandAboveVault1();
        _next(1);
        _swapExact(true, -0.01 ether);
        assertGt(core.getLiquidity(pool.toId()), 0);
        (, int24 tick) = _spot();
        assertLt(tick, center + 1080, "inside vault1's range");
    }

    function test_fullyFilledSwapPassesGuard() public {
        _activateBoth();
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        (uint160 before,) = _spot();
        BalanceDelta d = _swapExact(false, -500e6);
        (uint160 afterSwap,) = _spot();
        assertEq(afterSwap, before, "fully filled: the curve never moved");
        (, uint256 c1) = _claims(vault1);
        assertEq(c1, 500e6, "the whole input, fee included, goes to the vault");
        assertGt(d.amount0(), 0);
    }

    function test_noFillWhenInRangeLiquidityIsGone() public {
        _shiftRanges();
        _next(100);
        _push(center + 1200);
        // let the mark catch up with the pushed price, then back it with this block's first swap
        _next(1300);
        _swapExact(true, -0.001 ether);
        (int24 markTick, uint48 observedAt,,) = _mark();
        (, int24 spot) = _spot();
        assertEq(observedAt, vm.getBlockTimestamp());
        assertLe(spot, markTick);
        _post(vault1, false, 5000e6, type(uint128).max, uint64(vm.getBlockTimestamp() + 600));

        uint256 snap = vm.snapshotState();
        _swapExact(true, -0.1 ether);
        (, uint256 c1) = _claims(vault1);
        assertLt(c1, 5000e6, "control: with liquidity in range the order fills");
        vm.revertToState(snap);

        vm.startPrank(investor2);
        vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
        vm.stopPrank();
        assertEq(core.getLiquidity(pool.toId()), 0);
        snap = vm.snapshotState();
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        BalanceDelta twin = _swapExact(true, -0.1 ether);
        vm.revertToState(snap);
        BalanceDelta d = _swapExact(true, -0.1 ether);
        assertEq(BalanceDelta.unwrap(d), BalanceDelta.unwrap(twin), "same as the order-free swap");
        (, c1) = _claims(vault1);
        assertEq(c1, 5000e6, "no fill that would leave the pool without liquidity");
    }

    function test_judgeGapFreeMoveIsRefused() public {
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        bytes memory exhausted =
            hookError(address(liquidityHook), IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector);
        // Block A: the market drifts to just inside the upper edge.
        _next(100);
        _push(center + 1140);
        // Block B: the push that exhausted both ranges is refused; the edge itself is reachable.
        _next(100);
        _pushReverts(center + 1200, exhausted);
        _push(center + 1199);
        assertGt(core.getLiquidity(pool.toId()), 0);
        // Block C: the slide through empty ticks is refused.
        _next(100);
        _pushReverts(center + 1700, exhausted);
        (, int24 tick) = _spot();
        assertEq(tick, center + 1199);
        // Block D: the reference is rate limited toward the honest edge price, never past it.
        _next(100);
        (, int24 refTick,) = liquidityHook.read();
        assertLe(refTick, center + 1199);
    }

    // ------------------------------------------------------------- reference

    function test_readTable() public {
        // row 1: not initialised
        address bare = address(uint160(VENNOR_HOOK_FLAGS) | (uint160(0xB0A7) << 144));
        deployCodeTo("VennorHook.sol:VennorHook", abi.encode(core, address(this)), bare);
        (uint256 p, int24 t, uint64 at) = VennorHook(bare).read();
        assertEq(p, 0);
        assertEq(t, 0);
        assertEq(at, 0);

        // row 3, trading not open: the seed is clamped toward spot and stamped now
        (int24 seedTick, uint48 seededAt, uint48 seedBlock, bool open) = _mark();
        assertEq(seedTick, currentTick);
        assertEq(seededAt, vm.getBlockTimestamp());
        assertEq(seedBlock, 0, "the seed marks no block");
        assertFalse(open);
        _next(500);
        (p, t, at) = liquidityHook.read();
        assertEq(t, currentTick);
        assertEq(at, vm.getBlockTimestamp(), "an unopened pool does not age");
        assertEq(p, _priceWad(TickMath.getSqrtPriceAtTick(currentTick)));

        // row 3, trading open and backed: clamp(spot, mark +- elapsed), now; the first swap records exactly that
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        _next(1);
        _swapExact(true, -0.001 ether);
        _push(currentTick + 200);
        (int24 m0,,,) = _mark();
        _next(30);
        (p, t, at) = liquidityHook.read();
        assertEq(t, m0 + 30);
        assertEq(at, vm.getBlockTimestamp());

        // row 2: marked this block; moves and liquidity changes inside the block do not change it
        _swapExact(false, -1e6);
        (uint256 p2, int24 t2, uint64 at2) = liquidityHook.read();
        assertEq(t2, t, "the first swap recorded what read() reported before it");
        assertEq(p2, p);
        assertEq(at2, at);
        _push(currentTick - 300);
        vm.startPrank(investor1);
        vault1.exit(vault1.balanceOf(investor1) / 2, investor1, 0, 0);
        vm.stopPrank();
        (p2, t2, at2) = liquidityHook.read();
        assertEq(t2, t);
        assertEq(at2, at);

        // row 4: trading open with no in-range liquidity: the mark ages
        _strandRow4();
    }

    function _strandRow4() internal {
        vm.startPrank(investor1);
        vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        vm.startPrank(investor2);
        vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
        vm.stopPrank();
        assertEq(core.getLiquidity(pool.toId()), 0);
        (int24 markTick, uint48 observedAt,,) = _mark();
        _next(5000);
        (, int24 t, uint64 at) = liquidityHook.read();
        assertEq(t, markTick);
        assertEq(at, observedAt, "ages from the last backed observation");
    }

    function test_readIsConstantAcrossSwapsWithinABlock() public {
        _activateBoth();
        _swapExact(true, -0.01 ether);
        _push(currentTick + 150);
        _next(40);
        (uint256 p0, int24 t0, uint64 at0) = liquidityHook.read();
        _swapExact(true, -2 ether);
        _swapExact(false, -9000e6);
        _swapExact(true, -0.5 ether);
        (uint256 p1, int24 t1, uint64 at1) = liquidityHook.read();
        assertEq(p1, p0);
        assertEq(t1, t0);
        assertEq(at1, at0);
    }

    function testFuzz_pushHeldMovesReferenceByMinOfPushAndSeconds(uint256 pushSeed, uint256 heldSeed, bool up) public {
        _activateBoth();
        _swapExact(true, -0.001 ether);
        (int24 m0,,,) = _mark();
        int24 x = int24(int256(bound(pushSeed, 1, 1000)));
        uint256 k = bound(heldSeed, 1, 2000);
        _push(up ? m0 + x : m0 - x);
        (, int24 spot) = _spot();
        int256 moved = int256(spot) - int256(m0);
        uint256 dist = uint256(moved < 0 ? -moved : moved);
        _next(k);
        (, int24 t,) = liquidityHook.read();
        int256 expected = int256(m0) + (moved < 0 ? -int256(dist < k ? dist : k) : int256(dist < k ? dist : k));
        assertEq(int256(t), expected);
        _swapExact(true, -1e9);
        (int24 m1,,,) = _mark();
        assertEq(int256(m1), expected, "the block's first swap records the same value");
    }

    function test_longQuietPeriodReadsFresh() public {
        _activateBoth();
        _swapExact(true, -0.01 ether);
        _push(currentTick + 400);
        (, int24 spot) = _spot();
        _next(30 days);
        (, int24 t, uint64 at) = liquidityHook.read();
        assertEq(t, spot);
        assertEq(at, vm.getBlockTimestamp());
    }

    function test_priceLeftWithoutLiquidityAges() public {
        (, int24 t0, uint64 seen) = _strandAboveVault1();
        _next(4000);
        (, int24 t, uint64 at) = liquidityHook.read();
        assertEq(t, t0);
        assertEq(at, seen);
        assertGt(vm.getBlockTimestamp() - at, policy.oracleMaxAge, "stale for every vault");
    }

    function test_bothVaultsSettleOnLaggingHookReference() public {
        _activateBoth();
        _swapExact(true, -0.01 ether);
        _push(currentTick + 39);
        _next(10);
        (uint256 price, int24 refTick, uint64 at) = liquidityHook.read();
        (, int24 spot) = _spot();
        assertLt(refTick, spot, "the reference lags the pushed spot");
        assertEq(at, vm.getBlockTimestamp());
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.minPriceWad = b.minPriceWad = price * 995 / 1000;
        a.maxPriceWad = b.maxPriceWad = price * 1005 / 1000;
        executePair(a, b, PairClearinghouse.FillPlan(true, 400e6, 0, 0, 0));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
        (uint256 pa, int24 ta, uint64 ua) = vault1.sessionReference();
        (uint256 pb, int24 tb, uint64 ub) = vault2.sessionReference();
        assertEq(pa, pb);
        assertEq(ta, tb);
        assertEq(ua, ub);
    }

    function testFuzz_readPassesVaultCoherenceOverTickRange(uint160 sqrtSeed) public {
        uint160 sqrtPrice = uint160(bound(sqrtSeed, TickMath.MIN_SQRT_PRICE, TickMath.MAX_SQRT_PRICE - 1));
        address at = address(uint160(VENNOR_HOOK_FLAGS) | (uint160(0xC0DE) << 144));
        deployCodeTo("VennorHook.sol:VennorHook", abi.encode(core, address(this)), at);
        VennorHook h = VennorHook(at);
        PoolKey memory key =
            PoolKey(Currency.wrap(address(0x1000)), Currency.wrap(address(0x2000)), 3000, 60, IHooks(at));
        h.registerVault(address(new RegistrationStub(address(core), key)));
        h.registerVault(address(new RegistrationStub(address(core), key)));
        h.seal();
        core.initialize(key, sqrtPrice);
        (uint256 price, int24 tick, uint64 updated) = h.read();
        assertEq(tick, TickMath.getTickAtSqrtPrice(sqrtPrice));
        assertEq(updated, vm.getBlockTimestamp());
        uint160 lowerSqrt = TickMath.getSqrtPriceAtTick(tick);
        uint160 upperSqrt = TickMath.getSqrtPriceAtTick(tick + 1);
        uint256 lowerPrice = FullMath.mulDiv(lowerSqrt, uint256(lowerSqrt) * WAD, 1 << 192);
        uint256 upperPrice = FullMath.mulDivRoundingUp(upperSqrt, uint256(upperSqrt) * WAD, 1 << 192);
        if (lowerPrice == 0) {
            assertEq(price, 0, "below the supported precision the price is zero and the vault rejects it");
        } else {
            assertTrue(price >= lowerPrice && price <= upperPrice, "coherent");
        }
    }

    // ------------------------------------------------------------ fill gating

    function test_noFillAfterInBlockPushAgainstVault() public {
        _activateBoth();
        _next(1);
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        uint256 snap = vm.snapshotState();
        _swapExact(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertLt(c0, 1 ether, "control: fills without the push");
        vm.revertToState(snap);
        // the vault sells token0 and wants a high price: push it down first in the same block
        _swapExact(true, -1 ether);
        _swapExact(false, -500e6);
        (c0,) = _claims(vault1);
        assertEq(c0, 1 ether);
    }

    function test_noFillWhileSpotWorseThanRateLimitedMarkThenResumes() public {
        _activateBoth();
        _swapExact(true, -0.001 ether);
        (int24 m0,,,) = _mark();
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 7 days));
        _push(m0 - 300);
        _next(100);
        _swapExact(false, -1e6);
        (int24 m1,,,) = _mark();
        assertEq(m1, m0 - 100);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "spot is below the rate-limited mark");
        _next(150);
        _swapExact(false, -1e6);
        (c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "still below");
        _next(100);
        _swapExact(false, -1e6);
        (int24 m3,,,) = _mark();
        (, int24 spot) = _spot();
        assertEq(m3, spot, "caught up");
        (c0,) = _claims(vault1);
        assertLt(c0, 1 ether, "fills resume");
    }

    function test_deadlineAndAllowanceClearLazily() public {
        _activateBoth();
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp()));
        _post(vault2, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        vm.prank(address(vault2));
        core.approve(address(liquidityHook), _id(true), 0);
        _next(1);
        vm.recordLogs();
        _swapExact(false, -500e6);
        assertFalse(_order(0), "past deadline");
        assertFalse(_order(1), "no allowance");
        (uint256 a0,) = _claims(vault1);
        (uint256 b0,) = _claims(vault2);
        assertEq(a0 + b0, 2 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 cleared;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == VennorHook.OrderCleared.selector) ++cleared;
        }
        assertEq(cleared, 2);
    }

    function test_earlierPostedOrderFillsFirst() public {
        _activateBoth();
        _post(vault1, true, 0.5 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        _post(vault2, true, 0.5 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        uint256 snap = vm.snapshotState();
        _swapExact(false, -500e6);
        (uint256 a0,) = _claims(vault1);
        (uint256 b0,) = _claims(vault2);
        assertLt(a0, 0.5 ether);
        assertEq(b0, 0.5 ether);
        vm.revertToState(snap);
        // reposting puts vault1 behind vault2
        vm.startPrank(address(vault1));
        liquidityHook.postOrder(true, 1, uint64(vm.getBlockTimestamp() + 600));
        vm.stopPrank();
        _swapExact(false, -500e6);
        (a0,) = _claims(vault1);
        (b0,) = _claims(vault2);
        assertEq(a0, 0.5 ether);
        assertLt(b0, 0.5 ether);
    }

    function test_failedFillLeavesTheSwapToThePool() public {
        _activateBoth();
        _next(1);
        _post(vault1, true, 0.2 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        // an allowance above the escrowed claims makes the burn revert inside the fill
        vm.prank(address(vault1));
        core.approve(address(liquidityHook), _id(true), 10 ether);
        uint256 snap = vm.snapshotState();
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        BalanceDelta twin = _swapExact(false, -2000e6);
        vm.revertToState(snap);
        vm.recordLogs();
        BalanceDelta d = _swapExact(false, -2000e6);
        assertEq(BalanceDelta.unwrap(d), BalanceDelta.unwrap(twin), "same as the order-free swap");
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0.2 ether);
        assertEq(c1, 0);
        assertTrue(_order(0), "the order stays live");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != VennorHook.OrderFilled.selector, "no fill event survives");
        }
    }

    function test_priceLimitCrossedOrOutOfBoundsIsLeftToThePool() public {
        _activateBoth();
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        (uint160 s,) = _spot();
        vm.expectRevert();
        router.swap(pool, SwapParams(false, -1e6, s), PoolSwapTest.TestSettings(false, false), "");
        vm.expectRevert();
        router.swap(pool, SwapParams(false, -1e6, TickMath.MAX_SQRT_PRICE), PoolSwapTest.TestSettings(false, false), "");
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether);
    }

    function test_swapPathCallsOnlyThePoolManager() public {
        _activateBoth();
        _swapExact(true, -0.001 ether);
        _post(vault1, true, 0.3 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        _post(vault2, true, 0.3 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        _next(1);
        vm.startStateDiffRecording();
        _swapExact(false, -2000e6);
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        uint256 calls;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            if (a.accessor != address(liquidityHook) || uint8(a.kind) > uint8(VmSafe.AccountAccessKind.StaticCall)) {
                continue;
            }
            ++calls;
            assertTrue(a.account == address(core) || a.account == address(liquidityHook), "only the PoolManager");
        }
        assertGt(calls, 0);
        (uint256 a0,) = _claims(vault1);
        (uint256 b0,) = _claims(vault2);
        assertEq(a0 + b0, 0, "both orders filled on this path");
    }

    function test_orderAccess() public {
        vm.expectRevert(VennorHook.UnauthorizedVault.selector);
        liquidityHook.postOrder(true, 1, 0);
        vm.expectRevert(VennorHook.UnauthorizedVault.selector);
        liquidityHook.clearOrder();
        vm.prank(address(vault1));
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        liquidityHook.postOrder(true, 1, 0);
        _activateBoth();
        vm.prank(address(vault1));
        vm.expectRevert(VennorHook.InvalidOrder.selector);
        liquidityHook.postOrder(true, 0, 0);
        vm.expectRevert(BaseHook.NotSelf.selector);
        liquidityHook.fill(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1));
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        liquidityHook.beforeSwap(address(this), pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), "");
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        liquidityHook.afterSwap(
            address(this), pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), BalanceDelta.wrap(0), ""
        );
        vm.startPrank(address(vault2));
        liquidityHook.postOrder(false, 7, 9);
        (bool active, bool sell0, uint64 deadline, uint256 limit) = liquidityHook.orders(1);
        assertTrue(active);
        assertFalse(sell0);
        assertEq(deadline, 9);
        assertEq(limit, 7);
        liquidityHook.clearOrder();
        vm.stopPrank();
        assertFalse(_order(1));
    }

    // -------------------------------------------------------------- rounding

    struct Case {
        bool zeroForOne;
        bool exactIn;
        uint256 amount;
        uint256 size;
        uint256 limit;
        StrategyVault vault;
    }

    function _prepare(int24 preMove) internal {
        _activateBoth();
        preMove = int24(bound(preMove, -600, 600));
        _swapExact(true, -0.001 ether);
        if (preMove != 0) _push(currentTick + preMove);
        _next(1000);
    }

    function _case(bool zeroForOne, bool exactIn, uint256 amountSeed, uint256 sizeSeed, bool second)
        internal
        view
        returns (Case memory c)
    {
        c.zeroForOne = zeroForOne;
        c.exactIn = exactIn;
        c.amount = zeroForOne == exactIn ? bound(amountSeed, 1, 5 ether) : bound(amountSeed, 1, 10_000e6);
        c.size = zeroForOne ? bound(sizeSeed, 1, 20_000e6) : bound(sizeSeed, 1, 10 ether);
        c.vault = second ? vault2 : vault1;
    }

    function _run(Case memory c) internal {
        int256 specified = c.exactIn ? -int256(c.amount) : int256(c.amount);
        uint256 snap = vm.snapshotState();
        BalanceDelta twin;
        try this.trySwap(c.zeroForOne, specified) returns (BalanceDelta d) {
            twin = d;
        } catch {
            vm.revertToState(snap);
            return;
        }
        vm.revertToState(snap);
        bool sell0 = !c.zeroForOne;
        _post(c.vault, sell0, c.size, c.limit, uint64(vm.getBlockTimestamp() + 600));
        uint256 allowanceBefore = core.allowance(address(c.vault), address(liquidityHook), _id(sell0));
        (uint256 s0, uint256 s1) = _claims(c.vault);
        BalanceDelta got = _swapExact(c.zeroForOne, specified);
        (uint256 e0, uint256 e1) = _claims(c.vault);
        uint256 sold = sell0 ? s0 - e0 : s1 - e1;
        uint256 bought = sell0 ? e1 - s1 : e0 - s0;

        // the swapper: same specified amount, never a worse unspecified amount
        (int128 gotIn, int128 gotOut) = c.zeroForOne ? (got.amount0(), got.amount1()) : (got.amount1(), got.amount0());
        (int128 twinIn, int128 twinOut) =
            c.zeroForOne ? (twin.amount0(), twin.amount1()) : (twin.amount1(), twin.amount0());
        if (c.exactIn) {
            assertEq(gotIn, twinIn);
            assertGe(gotOut, twinOut, "exact in: at least the twin's output");
        } else {
            assertEq(gotOut, twinOut);
            assertGe(gotIn, twinIn, "exact out: at most the twin's input");
        }

        // the vault: claims move only under its allowance, at a rate no worse than its limit
        assertEq(allowanceBefore - core.allowance(address(c.vault), address(liquidityHook), _id(sell0)), sold);
        if (sold == 0) {
            assertEq(bought, 0);
        } else if (sell0) {
            assertGe(bought, FullMath.mulDivRoundingUp(sold, c.limit, WAD), "token0 seller at or above its limit");
        } else {
            assertGe(FullMath.mulDiv(bought, c.limit, WAD), sold, "token1 seller at or below its limit");
        }

        // deltas settled: nothing stays with the hook
        assertEq(core.balanceOf(address(liquidityHook), _id(true)), 0);
        assertEq(core.balanceOf(address(liquidityHook), _id(false)), 0);
        assertEq(coin0.balanceOf(address(liquidityHook)) + coin1.balanceOf(address(liquidityHook)), 0);
        lastSold = sold;
    }

    uint256 internal lastSold;

    function testFuzz_fillNeverWorseThanTwinAndHonoursLimit(
        bool zeroForOne,
        bool exactIn,
        uint256 amountSeed,
        uint256 sizeSeed,
        uint256 limitSeed,
        int24 preMove,
        bool second
    ) public {
        _prepare(preMove);
        Case memory c = _case(zeroForOne, exactIn, amountSeed, sizeSeed, second);
        (uint160 s,) = _spot();
        uint256 p = _priceWad(s);
        // the fill rate sits near spot divided by (1 - fee) for a token0 seller and spot times (1 - fee)
        // for a token1 seller: put the limit on both sides of it
        c.limit = zeroForOne
            ? FullMath.mulDiv(p, 9940 + limitSeed % 120, 10_000)
            : FullMath.mulDiv(p, 9970 + limitSeed % 120, 10_000);
        if (c.limit == 0) c.limit = 1;
        _run(c);
    }

    function testFuzz_looseLimitFills(
        bool zeroForOne,
        bool exactIn,
        uint256 amountSeed,
        uint256 sizeSeed,
        int24 preMove
    ) public {
        _prepare(preMove);
        Case memory c = _case(zeroForOne, exactIn, amountSeed, sizeSeed, false);
        c.amount = zeroForOne == exactIn ? bound(c.amount, 1e10, 5 ether) : bound(c.amount, 100, 10_000e6);
        c.size = zeroForOne ? bound(c.size, 100, 20_000e6) : bound(c.size, 1e10, 10 ether);
        c.limit = zeroForOne ? type(uint128).max : 1;
        lastSold = type(uint256).max;
        _run(c);
        if (lastSold != type(uint256).max) assertGt(lastSold, 0, "a loose limit always fills");
    }
}

/// @dev The builders' fill scenarios, and gas probes against the same swap on the order-free pool.
/// Gas values are the execution gas given to the router call; the 21,000 intrinsic and the
/// calldata cost are not included.
contract FlowHookGasTest is FlowHookBase, GasAcceptance {
    SwapParams internal sp;

    function _setUpCrossing() internal {
        _shiftRanges();
        if (seedFirst) _seedBuySlots(2);
        _next(1);
        _push(center + 1300);
        _next(1);
        _push(center - 1300);
        _next(3000);
        _swapExact(true, -1e9);
        _next(3000);
    }

    /// @dev 0: two orders filled, first claim mints, remainder crosses two ticks (exact in)
    /// 1: the same exact out to the price limit; 2: two orders, the second partly, full fill;
    /// 3: both orders rejected on their limit; 4: both orders dead and cleared.
    function _scenario(uint256 kind) internal {
        _setUpCrossing();
        (uint160 s,) = _spot();
        uint256 limit = kind == 3 ? _priceWad(s) * 2 : 1;
        uint64 deadline = uint64(kind == 4 ? vm.getBlockTimestamp() - 1 : vm.getBlockTimestamp() + 600);
        _post(vault1, true, 0.2 ether, limit, deadline);
        _post(vault2, true, kind == 2 ? 5 ether : 0.2 ether, limit, deadline);
        uint160 to = TickMath.getSqrtPriceAtTick(center + 1300);
        if (kind == 1) sp = SwapParams(false, 100 ether, to);
        else if (kind == 2) sp = SwapParams(false, -2000e6, to);
        else sp = SwapParams(false, -100_000e6, to);
    }

    function _attempt(uint256 x) internal returns (bool ok, bool filled) {
        (uint256 a0,) = _claims(vault1);
        (uint256 b0,) = _claims(vault2);
        try router.swap{gas: x}(pool, sp, PoolSwapTest.TestSettings(false, false), "") {
            ok = true;
        } catch {}
        (uint256 c0,) = _claims(vault1);
        (uint256 d0,) = _claims(vault2);
        filled = c0 != a0 || d0 != b0;
    }

    function _twinAndOrder(uint256 kind) internal returns (uint256 twin, uint256 order) {
        _scenario(kind);
        order = vm.snapshotState();
        vm.startPrank(address(vault1));
        liquidityHook.clearOrder();
        vm.stopPrank();
        vm.startPrank(address(vault2));
        liquidityHook.clearOrder();
        vm.stopPrank();
        twin = vm.snapshotState();
    }

    /// @dev Scenarios 0 to 2 each fill both orders.
    function test_worstCaseScenariosFill() public {
        for (uint256 kind; kind < 3; ++kind) {
            uint256 snap = vm.snapshotState();
            _scenario(kind);
            (uint256 b0,) = _claims(vault2);
            router.swap(pool, sp, PoolSwapTest.TestSettings(false, false), "");
            (uint256 c0, uint256 c1) = _claims(vault1);
            (uint256 d0, uint256 d1) = _claims(vault2);
            assertEq(c0, 0, "first order filled in full");
            assertLt(d0, b0, "second order filled");
            assertGt(c1, 0);
            assertGt(d1, 0);
            vm.revertToState(snap);
        }
    }

    // ------------------------------------- Amendment 2.1, acceptance tests 1 to 3

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        return _attempt(gasLimit);
    }

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    /// @dev One row: the builders' scenario through PoolSwapTest, the orders posted directly.
    /// `seeded`: both vaults hold a seeded token1 claim left by an earlier flow. openFlow itself
    /// cannot open here: after the crossing set-up both vaults are over the 85% base bound.
    function _scenarioRow(uint256 kind, bool seeded) internal {
        seedFirst = seeded;
        (uint256 twin, uint256 order) = _twinAndOrder(kind);
        Acceptance memory a = _acceptance(order, twin, address(liquidityHook));
        _assertAcceptance(
            "PoolSwapTest",
            string.concat("scenario ", vm.toString(kind)),
            seeded ? "seed from an earlier flow, posted directly" : "no, posted directly",
            a
        );
    }

    function test_gasAcceptanceScenario0() public {
        _scenarioRow(0, false);
    }

    function test_gasAcceptanceScenario0Seeded() public {
        _scenarioRow(0, true);
    }

    function test_gasAcceptanceScenario1() public {
        _scenarioRow(1, false);
    }

    function test_gasAcceptanceScenario1Seeded() public {
        _scenarioRow(1, true);
    }

    function test_gasAcceptanceScenario2() public {
        _scenarioRow(2, false);
    }

    function test_gasAcceptanceScenario2Seeded() public {
        _scenarioRow(2, true);
    }

    function test_gasAcceptanceScenario3() public {
        _scenarioRow(3, false);
    }

    function test_gasAcceptanceScenario3Seeded() public {
        _scenarioRow(3, true);
    }

    function test_gasAcceptanceScenario4() public {
        _scenarioRow(4, false);
    }

    function test_gasAcceptanceScenario4Seeded() public {
        _scenarioRow(4, true);
    }

    /// @dev openFlow cannot open either vault's order in the crossing set-up the scenarios share.
    function test_crossingSetUpCannotOpenAFlow() public {
        _setUpCrossing();
        (uint256 price,,) = liquidityHook.read();
        for (uint256 i; i < 2; ++i) {
            PairClearinghouse.Intent memory a = intent(i == 0, true, 0.2 ether, 1);
            a.nonce = 2;
            a.minPriceWad = price * 999 / 1000;
            a.maxPriceWad = price * 1001 / 1000 + 1;
            a.validAfter = uint64(vm.getBlockTimestamp());
            a.deadline = uint64(vm.getBlockTimestamp() + 600);
            bytes memory sig = signFlow(a, i == 0 ? MANAGER_KEY_1 : MANAGER_KEY_2);
            vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
            clearing.openFlow(a, sig);
        }
    }
}
