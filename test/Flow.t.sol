// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";

contract FlowTest is NativeFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    address internal trader = address(0x7777);

    function setUp() public override {
        super.setUp();
        router = new PoolSwapTest(core);
        coin0.mint(trader, 1000 ether);
        coin1.mint(trader, 2_000_000e6);
        vm.startPrank(trader);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _swap(bool zeroForOne, int256 amount) internal returns (BalanceDelta delta) {
        vm.prank(trader);
        delta = router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _claims(StrategyVault v) internal view returns (uint256 c0, uint256 c1) {
        c0 = core.balanceOf(address(v), uint160(address(coin0)));
        c1 = core.balanceOf(address(v), uint160(address(coin1)));
    }

    function _open(bool first, bool sell0, uint256 sell, uint256 minBuy)
        internal
        returns (PairClearinghouse.Intent memory a)
    {
        a = intent(first, sell0, sell, minBuy);
        clearing.openFlow(a, signFlow(a, first ? MANAGER_KEY_1 : MANAGER_KEY_2));
    }

    function test_openEscrowsClaimsKeepsRangeAndEpochSpendsNonce() public {
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        uint256 epoch = vault1.positionEpoch();
        VennorTypes.Position memory p = vault1.position();
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether);
        assertEq(c1, 1, "the buy-side seed");
        assertEq(core.allowance(address(vault1), address(liquidityHook), uint160(address(coin0))), 1 ether);
        assertEq(vault1.positionEpoch(), epoch);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce), "the nonce is spent at open");
        VennorTypes.Position memory q = vault1.position();
        assertEq(q.lower, p.lower);
        assertEq(q.upper, p.upper);
        assertLt(q.liquidity, p.liquidity);
        (uint256 u0, uint256 u1) = vault1.totalAssets();
        assertApproxEqAbs(u0, t0, 5);
        assertApproxEqAbs(u1, t1, 5);
        console2.log("liquidity kept bps", uint256(q.liquidity) * 10_000 / p.liquidity);
    }

    function test_exactInFillThenSolverResidualSettlesOnce() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        (uint160 sqrtBefore,,,) = core.getSlot0(pool.toId());
        BalanceDelta d = _swap(false, -500e6);
        (uint160 sqrtAfter,,,) = core.getSlot0(pool.toId());
        assertEq(sqrtAfter, sqrtBefore, "fully filled by the order");
        assertEq(d.amount1(), -500e6);
        uint256 got = uint256(int256(d.amount0()));
        assertApproxEqRel(got, 249250000000000000, 1e9);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether - got);
        assertEq(c1, 500e6 + 1, "what the fill paid, above the seed");
        uint256 budget = vault1.remainingBudgetQuote();
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(2000e6, 0));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
        assertEq(core.allowance(address(vault1), address(liquidityHook), uint160(address(coin0))), 0);
        assertLe(budget - vault1.remainingBudgetQuote(), 10);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, sig);
    }

    function test_exactOutFillBothDirections() public {
        _open(true, true, 1 ether, 1990e6);
        _open(false, false, 1600e6, 0.79 ether);
        (uint160 sqrtBefore,,,) = core.getSlot0(pool.toId());
        BalanceDelta d = _swap(false, int256(0.1 ether));
        assertEq(d.amount0(), int128(0.1 ether));
        // 0.1 token0 at 2000 plus 30 bps on the input, rounded down for the swapper
        assertApproxEqAbs(d.amount1(), -200_601804, 1);
        int128 paid1 = -d.amount1();
        d = _swap(true, int256(400e6));
        assertEq(d.amount1(), int128(400e6));
        assertApproxEqRel(uint256(int256(-d.amount0())), 200601805416248747, 1e9);
        int128 paid0 = -d.amount0();
        (uint160 sqrtAfter,,,) = core.getSlot0(pool.toId());
        assertEq(sqrtAfter, sqrtBefore);
        (uint256 a0, uint256 a1) = _claims(vault1);
        assertEq(a0, 0.9 ether);
        assertEq(a1, uint256(int256(paid1)) + 1, "paid, above vault1's token1 seed");
        (uint256 b0, uint256 b1) = _claims(vault2);
        assertEq(b1, 1200e6);
        assertEq(b0, uint256(int256(paid0)) + 1, "paid, above vault2's token0 seed");
    }

    function test_swapLargerThanOrderRunsRemainderOnCurve() public {
        _open(true, true, 1 ether, 1990e6);
        (uint160 sqrtBefore,,,) = core.getSlot0(pool.toId());
        BalanceDelta d = _swap(false, -4000e6);
        (uint160 sqrtAfter,,,) = core.getSlot0(pool.toId());
        assertGt(sqrtAfter, sqrtBefore);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertApproxEqAbs(c1, 2006_018055, 2);
        assertGt(uint256(int256(d.amount0())), 1 ether);
    }

    function test_fillNeverWorseThanUntouchedSwap() public {
        uint256 snap = vm.snapshotState();
        BalanceDelta plain = _swap(false, -3000e6);
        vm.revertToState(snap);
        _open(true, true, 1 ether, 1990e6);
        BalanceDelta filled = _swap(false, -3000e6);
        assertGe(filled.amount0(), plain.amount0());
        console2.log("plain out", uint256(int256(plain.amount0())), "filled out", uint256(int256(filled.amount0())));
    }

    function test_spotPushedAgainstVaultInBlockIsNotFilled() public {
        _open(true, true, 1 ether, 1990e6);
        // The vault sells token0 and wants a high price. Push the price down first.
        _swap(true, -1 ether);
        BalanceDelta d = _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "no fill below the block's opening price");
        assertEq(d.amount1(), -500e6);
    }

    function test_sameDirectionSwapUntouched() public {
        _open(true, true, 1 ether, 1990e6);
        _swap(true, -0.5 ether);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether);
        assertEq(c1, 1, "the seed only");
    }

    function test_expiryAndCloseStopFills() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        uint256 wallet0 = coin0.balanceOf(address(vault1));
        vm.prank(vm.addr(MANAGER_KEY_1));
        vault1.closeFlow();
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 0, "claims recalled by the close");
        assertEq(coin0.balanceOf(address(vault1)), wallet0 + 1 ether, "nothing filled after the close");
        (bool active,,,) = liquidityHook.orders(0);
        assertFalse(active, "order cleared by the close");
        _open(false, true, 0.5 ether, 990e6);
        vm.warp(a.deadline + 1);
        vm.roll(vm.getBlockNumber() + 1);
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        _swap(false, -500e6);
        (c0,) = _claims(vault2);
        assertEq(c0, 0.5 ether);
    }

    function test_exitDuringOrderPaysProRataOnClaimsAndClosesFlow() public {
        _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        vm.prank(investor1);
        (uint256 out0, uint256 out1) = vault1.exit(0.5 ether, investor1, 0, 0);
        assertApproxEqAbs(out0, t0 / 2, 2000);
        assertApproxEqAbs(out1, t1 / 2, 5);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0, "the exit closed the flow and recalled every claim");
        assertEq(c1, 1, "but the seed");
        (bool open,,,,,) = vault1.flow();
        assertFalse(open);
        assertEq(core.allowance(address(vault1), address(liquidityHook), uint160(address(coin0))), 0);
        uint256 wallet0 = coin0.balanceOf(address(vault1));
        _swap(false, -500e6);
        assertEq(coin0.balanceOf(address(vault1)), wallet0, "closed by exit");
        vm.prank(investor1);
        vault1.exit(0.5 ether, investor1, 0, 0);
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "the seed stays with the PoolManager");
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
    }

    function test_pairRouteCrossesOnlyTheUnfilledRemainder() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        // a has 0.75075 token0 left (1501.5 quote); b's 1600 quote crosses 0.75075 and leaves 98.5 quote for the solver.
        bytes32 batch = executePair(a, b, PairClearinghouse.FillPlan(true, 0, 0.049 ether, 0, 0));
        assertTrue(batch != bytes32(0));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
    }

    function test_orderLargerThanIdleAllowanceCannotOpen() public {
        PairClearinghouse.Intent memory a = intent(true, true, 5 ether, 9950e6);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
        clearing.openFlow(a, sig);
        a = intent(true, true, 3 ether, 5970e6);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
    }

    function test_fillFailureDegradesToUntouchedSwap() public {
        _open(true, true, 1 ether, 1990e6);
        uint256 snap = vm.snapshotState();
        vm.prank(vm.addr(MANAGER_KEY_1));
        vault1.closeFlow();
        BalanceDelta plain = _swap(false, -500e6);
        vm.revertToState(snap);
        vm.mockCallRevert(address(core), abi.encodeWithSelector(core.mint.selector), "boom");
        BalanceDelta d = _swap(false, -500e6);
        vm.clearMockedCalls();
        assertEq(d.amount0(), plain.amount0());
        assertEq(d.amount1(), plain.amount1());
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether);
        assertEq(c1, 1, "the seed only");
    }

    function test_twoSameSideOrdersFillOldestFirst() public {
        _open(false, true, 0.5 ether, 995e6);
        _open(true, true, 1 ether, 1990e6);
        _swap(false, -1500e6);
        (uint256 b0,) = _claims(vault2);
        (uint256 a0,) = _claims(vault1);
        assertEq(b0, 0, "older order fully filled first");
        assertLt(a0, 1 ether);
        assertGt(a0, 0.7 ether);
    }

    function test_limitAboveReferenceWaitsForBetterSpot() public {
        // signed rate 2010 per token0 is stricter than the 2000 reference
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 2010e6);
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "spot plus fee 2006 is below the signed 2010");
        _swap(false, -20_000e6);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.roll(vm.getBlockNumber() + 1);
        _swap(false, -500e6);
        (c0,) = _claims(vault1);
        assertLt(c0, 1 ether);
        a;
    }

    function test_flowLossWouldBeChargedToBudget() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        // simulate a faulty hook: it burns escrow and pays only half the reference value
        vm.startPrank(address(liquidityHook));
        core.transferFrom(address(vault1), address(0xdead), uint160(address(coin0)), 0.5 ether);
        vm.stopPrank();
        uint256 budget = vault1.remainingBudgetQuote();
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(1000e6, 0));
        // the solver can make the signed minimum whole, but the vault still measures 1000 of flow loss itself
        vm.expectRevert(StrategyVault.CostLimitExceeded.selector);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(3980e6, 0));
        a.maxActionCostQuote = 2000e6;
        sig = sign(a, MANAGER_KEY_1);
        // a different intent (cap raised) cannot run while the flow is open
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(2000e6, 0));
        assertEq(vault1.remainingBudgetQuote(), budget);
        vm.prank(investor1);
        vault1.exit(1 ether, investor1, 0, 0);
    }

    function test_gasNoOrder() public {
        _swap(false, -500e6);
        vm.prank(trader);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(false, -500e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        console2.log("swap gas, no order, later in block", g - gasleft());
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(trader);
        g = gasleft();
        router.swap(pool, SwapParams(false, -500e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        console2.log("swap gas, no order, first in block", g - gasleft());
    }

    function test_gasWithFill() public {
        _open(true, true, 1 ether, 1990e6);
        vm.prank(trader);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(false, -500e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        console2.log("swap gas, first fill, first in block", g - gasleft());
        vm.prank(trader);
        g = gasleft();
        router.swap(pool, SwapParams(false, -500e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        console2.log("swap gas, second fill, later in block", g - gasleft());
        vm.prank(trader);
        g = gasleft();
        router.swap(pool, SwapParams(false, -4000e6, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        console2.log("swap gas, fill then curve", g - gasleft());
    }
}

/// @dev Both vaults use the pair's own hook as their reference.
abstract contract SelfReferenceFixture is NativeFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;

    function setUp() public virtual override {
        vm.warp(1_800_000_000);
        core = new PoolManager(address(this));
        clearing = new PairClearinghouse(core, address(this));
        NativeTestToken x = new NativeTestToken();
        NativeTestToken y = new NativeTestToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        initialSqrtPrice = 3543191142285914205922034; // sqrt(2e9 / 1e18) in Q96
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        center = currentTick / 60 * 60;
        if (center > currentTick) center -= 60;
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
        pool = PoolKey(Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), 3000, 60, IHooks(address(liquidityHook)));
        policy = VennorTypes.Mandate({
            initialLower: center - 1200, initialUpper: center + 1200,
            minWidth: 120, maxWidth: 3600, maxCenterDeviation: 1200, maxSpotDeviation: _spotDeviation(),
            minRebalanceInterval: 60, oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 10), expiry: uint64(block.timestamp + 7 days),
            maxIdleBps: 2000, minBaseValueBps: 1500, maxBaseValueBps: 8500,
            maxActionCostBps: 100, sessionBudgetQuote: 1000e6, roundingToleranceQuote: 10
        });
        vault1 = new StrategyVault(core, pool, curatorAddress(true), address(clearing), liquidityHook, policy, address(this));
        vault2 = new StrategyVault(core, pool, curatorAddress(false), address(clearing), liquidityHook, policy, address(this));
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
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
    }

    /// @dev The factory's displacement cap for a hook-referenced pair at this fee (Amendment 3.1).
    function _spotDeviation() internal view virtual returns (int24) {
        return int24(uint24(pool.fee / 100)) - 1;
    }

    function _swap(bool zeroForOne, int256 amount) internal {
        router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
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

    function _shiftRanges() internal {
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(vm.getBlockTimestamp() + 61);
        _swap(true, -0.3 ether);
        _swap(false, -700e6);
        (uint256 price,,) = liquidityHook.read();
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.minPriceWad = b.minPriceWad = price * 999 / 1000;
        a.maxPriceWad = b.maxPriceWad = price * 1001 / 1000;
        executePair(a, b, PairClearinghouse.FillPlan(true, 400e6, 0, 0, 0));
    }

    /// @dev Leaves the price at center+1200 with no in-range liquidity: vault2 alone covered
    /// it and exits in kind. Returns the reference read before the push and the push time.
    function _strandAboveVault1() internal returns (uint256 p0, int24 t0, uint64 seen) {
        _shiftRanges();
        vm.warp(vm.getBlockTimestamp() + 100);
        vm.roll(vm.getBlockNumber() + 1);
        (p0, t0,) = liquidityHook.read();
        router.swap(
            pool,
            SwapParams(false, -1_000_000e6, TickMath.getSqrtPriceAtTick(center + 1200)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        seen = uint64(vm.getBlockTimestamp());
        vm.warp(seen + 100);
        vm.roll(vm.getBlockNumber() + 1);
        vm.startPrank(investor2);
        vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
        vm.stopPrank();
        assertEq(core.getLiquidity(pool.toId()), 0);
    }
}

contract SelfReferenceTest is SelfReferenceFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function test_swapBeforeFirstLiquidityRevertsAndActivationUsesInitPrice() public {
        vm.expectRevert();
        _swap(true, -1 ether);
        vm.expectRevert();
        _swap(false, -1000e6);
        (uint256 price, int24 tick, uint64 at) = liquidityHook.read();
        assertEq(tick, currentTick);
        assertEq(at, block.timestamp);
        uint160 tickPrice = TickMath.getSqrtPriceAtTick(currentTick);
        assertEq(price, FullMath.mulDiv(tickPrice, uint256(tickPrice) * 1e18, 1 << 192), "priced at the reference tick");
        assertApproxEqRel(price, QUOTE, 1e14);
        vm.warp(block.timestamp + 30 days);
        (,, at) = liquidityHook.read();
        assertEq(at, block.timestamp, "an immovable initial price does not age");
        vm.warp(1_800_000_011);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        _swap(true, -1 ether);
    }

    function test_readIsBlockStartPriceAndIdenticalForBothVaults() public {
        vm.warp(block.timestamp + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(block.timestamp + 61);
        (uint256 p0, int24 t0, uint64 at0) = liquidityHook.read();
        _swap(true, -3 ether);
        (uint256 p1, int24 t1, uint64 at1) = liquidityHook.read();
        assertEq(p1, p0);
        assertEq(t1, t0);
        assertEq(at1, at0);
        _swap(false, -9000e6);
        (p1, t1, at1) = liquidityHook.read();
        assertEq(p1, p0);
        (, int24 spot,,) = core.getSlot0(pool.toId());
        assertTrue(spot != t0);
        vm.warp(block.timestamp + 1);
        vm.roll(vm.getBlockNumber() + 1);
        (p1, t1, at1) = liquidityHook.read();
        assertEq(t1, spot > t0 ? t0 + 1 : t0 - 1, "the reference moves at most one tick per second");
        assertEq(at1, block.timestamp);
        // quiet for longer than oracleMaxAge while backed by liquidity: still current
        vm.warp(block.timestamp + 2 days);
        vm.roll(vm.getBlockNumber() + 1);
        (p1, t1, at1) = liquidityHook.read();
        assertEq(t1, spot);
        assertEq(at1, block.timestamp);
    }

    function test_pushBeforeSecondActivationIsRefused() public {
        vm.warp(block.timestamp + 11);
        consentAndActivate(vm, vault1);
        int24[6] memory pushes = [int24(120), 180, 240, 300, 420, 600];
        for (uint256 i; i < pushes.length; ++i) {
            vm.expectRevert(_hookError(IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector));
            router.swap(
                pool,
                SwapParams(false, -1_000_000e6, TickMath.getSqrtPriceAtTick(currentTick + pushes[i])),
                PoolSwapTest.TestSettings(false, false),
                ""
            );
        }
        consentAndActivate(vm, vault2);
        (, int24 spot,,) = core.getSlot0(pool.toId());
        assertEq(spot, currentTick, "the second vault activates at the untouched price");
    }

    function test_pairCrossSettlesOnHookReference() public {
        vm.warp(block.timestamp + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(block.timestamp + 61);
        _swap(true, -0.3 ether);
        _swap(false, -700e6);
        (uint256 price,,) = liquidityHook.read();
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.minPriceWad = b.minPriceWad = price * 999 / 1000;
        a.maxPriceWad = b.maxPriceWad = price * 1001 / 1000;
        executePair(a, b, PairClearinghouse.FillPlan(true, 400e6, 0, 0, 0));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
    }

    /// @dev Shifts vault1 to [center-1320, center+1080] and vault2 to [center-1080, center+1320]
    /// through a crossed pair session on the hook reference.
    function test_swapCannotLeavePriceOutsideAllRanges() public {
        vm.warp(block.timestamp + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(block.timestamp + 61);
        vm.expectRevert(_hookError(IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector));
        router.swap(
            pool,
            SwapParams(false, -1_000_000e6, TickMath.getSqrtPriceAtTick(center + 6000)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function test_priceLeftWithoutLiquidityFreezesReferenceThenGoesStale() public {
        (uint256 p0, int24 t0, uint64 seen) = _strandAboveVault1();
        (uint256 p1, int24 t1, uint64 at1) = liquidityHook.read();
        assertEq(p1, p0);
        assertEq(t1, t0);
        assertEq(at1, seen, "last backed observation keeps its own time");
        // moving the price through empty space is refused
        vm.expectRevert(_hookError(IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector));
        router.swap(
            pool,
            SwapParams(false, -1, TickMath.getSqrtPriceAtTick(center + 30000)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        vm.warp(seen + 200);
        vm.roll(vm.getBlockNumber() + 1);
        (p1, t1, at1) = liquidityHook.read();
        assertEq(p1, p0);
        assertEq(at1, seen);
        // within oracleMaxAge the frozen reference is too far from spot to price a session
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.nonce = 2;
        a.minPriceWad = p0;
        a.maxPriceWad = p0;
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.InvalidReference.selector);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(2000e6, 0));
        vm.warp(seen + 3601);
        vm.roll(vm.getBlockNumber() + 1);
        (,, at1) = liquidityHook.read();
        assertEq(at1, seen, "stale after oracleMaxAge");
        // selling back into vault1's range from empty ticks succeeds and restores a backed price one block later
        _swap(true, -1 ether);
        assertGt(core.getLiquidity(pool.toId()), 0);
        (,, at1) = liquidityHook.read();
        assertEq(at1, seen, "same block still reports the last backed observation");
        vm.warp(seen + 3602);
        vm.roll(vm.getBlockNumber() + 1);
        (,, at1) = liquidityHook.read();
        assertEq(at1, seen + 3602);
    }
}

contract FlowBoundsTest is NativeFixture {
    function test_openChecksBaseBoundsAsIfFullyFilled() public {
        // ~50% base today; selling 3 token0 of 20 is fine, but a mandate floor just under today's share is not
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 baseBps = a0 * QUOTE / 1e18 * 10_000 / (a0 * QUOTE / 1e18 + a1);
        assertGt(baseBps, 4500);
        PairClearinghouse.Intent memory a = intent(true, true, 3 ether, 5970e6);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
    }
}
