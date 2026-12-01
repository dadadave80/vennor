// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {FlowHookBase, hookError} from "test/FlowHook.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TransientStateLibrary} from "v4-core/src/libraries/TransientStateLibrary.sol";

/// @dev A caller that does what real integrators do around a swap inside its own unlock: pays
/// before swapping, borrows first, swaps twice. It holds its own tokens and settles exactly.
contract ProbeRouter is IUnlockCallback {
    using TransientStateLibrary for IPoolManager;

    enum Mode {
        PayFirst,
        BorrowFirst,
        TwoSwaps,
        SyncOutputFirst
    }

    IPoolManager internal immutable manager;

    constructor(IPoolManager m) {
        manager = m;
    }

    function run(Mode mode, PoolKey memory key, SwapParams memory a, SwapParams memory b, uint256 prepay)
        external
        returns (BalanceDelta first, BalanceDelta second)
    {
        (first, second) = abi.decode(manager.unlock(abi.encode(mode, key, a, b, prepay)), (BalanceDelta, BalanceDelta));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (Mode mode, PoolKey memory key, SwapParams memory a, SwapParams memory b, uint256 prepay) =
            abi.decode(data, (Mode, PoolKey, SwapParams, SwapParams, uint256));
        Currency input = a.zeroForOne ? key.currency0 : key.currency1;
        Currency output = a.zeroForOne ? key.currency1 : key.currency0;
        BalanceDelta first;
        BalanceDelta second;
        if (mode == Mode.PayFirst) {
            manager.sync(input);
            NativeTestToken(Currency.unwrap(input)).transfer(address(manager), prepay);
            first = manager.swap(key, a, "");
            manager.settle();
        } else if (mode == Mode.BorrowFirst) {
            manager.take(output, address(this), prepay);
            first = manager.swap(key, a, "");
            manager.sync(output);
            NativeTestToken(Currency.unwrap(output)).transfer(address(manager), prepay);
            manager.settle();
        } else if (mode == Mode.TwoSwaps) {
            first = manager.swap(key, a, "");
            second = manager.swap(key, b, "");
        } else {
            manager.sync(output);
            first = manager.swap(key, a, "");
        }
        _close(key.currency0);
        _close(key.currency1);
        return abi.encode(first, second);
    }

    function _close(Currency c) internal {
        int256 d = manager.currencyDelta(address(this), c);
        if (d > 0) manager.take(c, address(this), uint256(d));
        if (d < 0) {
            manager.sync(c);
            NativeTestToken(Currency.unwrap(c)).transfer(address(manager), uint256(-d));
            manager.settle();
        }
    }
}

/// @dev Shared assertions for the swapper side of a fill.
abstract contract SwapperChecks {
    struct Side {
        uint256 paid;
        uint256 got;
    }

    function _side(BalanceDelta d, bool zeroForOne) internal pure returns (Side memory s) {
        (int128 inD, int128 outD) = zeroForOne ? (d.amount0(), d.amount1()) : (d.amount1(), d.amount0());
        s.paid = inD < 0 ? uint256(int256(-inD)) : 0;
        s.got = outD > 0 ? uint256(int256(outD)) : 0;
    }
}

/// @dev Accounting and liveness of other people's swaps on the external-oracle pair, where the
/// end-liquidity guard does not apply and the fill may run while spot sits in empty ticks.
contract RefuteExternalAccountingTest is NativeFixture, IUnlockCallback, SwapperChecks {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    ProbeRouter internal probe;

    function setUp() public override {
        super.setUp();
        router = new PoolSwapTest(core);
        probe = new ProbeRouter(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        coin0.mint(address(this), 10_000 ether);
        coin1.mint(address(this), 100_000_000e6);
        coin0.mint(address(probe), 1000 ether);
        coin1.mint(address(probe), 2_000_000e6);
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

    function _post(StrategyVault v, bool sell0, uint256 amount, uint256 limit) internal {
        Currency c = sell0 ? pool.currency0 : pool.currency1;
        core.unlock(abi.encode(address(v), c, amount));
        uint64 deadline = uint64(vm.getBlockTimestamp() + 600);
        vm.startPrank(address(v));
        core.approve(address(liquidityHook), _id(sell0), amount);
        liquidityHook.postOrder(sell0, limit, deadline);
        vm.stopPrank();
    }

    function _swap(SwapParams memory p) internal returns (BalanceDelta) {
        return router.swap(pool, p, PoolSwapTest.TestSettings(false, false), "");
    }

    function swapExternal(SwapParams memory p, bytes memory hookData) external returns (BalanceDelta) {
        return router.swap(pool, p, PoolSwapTest.TestSettings(false, false), hookData);
    }

    function _limit(bool zeroForOne) internal pure returns (uint160) {
        return zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
    }

    function _push(int24 toTick) internal {
        (, int24 tick,,) = core.getSlot0(pool.toId());
        if (toTick == tick) return;
        bool down = toTick < tick;
        _swap(SwapParams(down, down ? -int256(1000 ether) : -int256(10_000_000e6), TickMath.getSqrtPriceAtTick(toTick)));
    }

    function _hookHoldsNothing() internal view {
        assertEq(core.balanceOf(address(liquidityHook), _id(true)), 0, "hook claims token0");
        assertEq(core.balanceOf(address(liquidityHook), _id(false)), 0, "hook claims token1");
        assertEq(coin0.balanceOf(address(liquidityHook)) + coin1.balanceOf(address(liquidityHook)), 0, "hook tokens");
    }

    /// @notice Fuzz on the external-oracle pair. A new block is marked by a priming swap, spot is
    /// pushed anywhere in the same block (including past every range into empty ticks), a loose
    /// order rests, and a swap of any size up to well past the pool's depth runs. Against the
    /// same swap with no order: the swapper never receives less, never pays more for the same
    /// output, and any extra amount it trades is traded at no worse than spot less the fee.
    function testFuzz_externalPairNeverWorseThanTwin(
        bool zeroForOne,
        bool exactIn,
        uint256 amountSeed,
        uint256 sizeSeed,
        int24 pushSeed,
        bool second
    ) public {
        vm.roll(block.number + 1);
        _swap(SwapParams(true, -1e12, _limit(true)));
        int24 push = int24(bound(pushSeed, -3000, 3000));
        _push(currentTick + push);
        uint256 amount = zeroForOne == exactIn ? bound(amountSeed, 1, 80 ether) : bound(amountSeed, 1, 200_000e6);
        uint256 size = zeroForOne ? bound(sizeSeed, 1, 50_000e6) : bound(sizeSeed, 1, 25 ether);
        SwapParams memory p = SwapParams(zeroForOne, exactIn ? -int256(amount) : int256(amount), _limit(zeroForOne));
        (uint160 sqrtSpot,,,) = core.getSlot0(pool.toId());

        uint256 snap = vm.snapshotState();
        Side memory twin = _side(_swap(p), zeroForOne);
        vm.revertToState(snap);

        StrategyVault v = second ? vault2 : vault1;
        bool sell0 = !zeroForOne;
        _post(v, sell0, size, sell0 ? 1 : type(uint128).max);
        uint256 claimsBefore = core.balanceOf(address(v), _id(sell0));
        uint256 allowanceBefore = core.allowance(address(v), address(liquidityHook), _id(sell0));
        Side memory got = _side(_swap(p), zeroForOne);
        uint256 sold = claimsBefore - core.balanceOf(address(v), _id(sell0));
        assertEq(allowanceBefore - core.allowance(address(v), address(liquidityHook), _id(sell0)), sold);

        if (exactIn) {
            assertLe(got.paid, amount, "never more than the specified input");
            assertGe(got.got, twin.got, "exact in: at least the twin's output");
            if (got.paid > twin.paid) {
                uint256 extra = got.paid - twin.paid;
                uint256 fair = _atSpot(FullMath.mulDiv(extra - 1, 997_000, 1_000_000), sqrtSpot, zeroForOne, false);
                assertGe(got.got - twin.got + 2, fair, "extra input bought at spot less fee");
            }
        } else {
            assertLe(got.got, amount, "never more than the specified output");
            assertGe(got.got, twin.got, "exact out: at least the twin's output");
            if (got.got == twin.got) {
                assertLe(got.paid, twin.paid, "same output, no more input");
            } else {
                uint256 extraOut = got.got - twin.got;
                uint256 cost =
                    FullMath.mulDivRoundingUp(_atSpot(extraOut + 1, sqrtSpot, !zeroForOne, true), 1_000_000, 997_000);
                assertLe(got.paid, twin.paid + cost + 2, "extra output paid at spot plus fee");
            }
        }
        _hookHoldsNothing();
    }

    /// @dev Amount converted at the spot price, rounded down or up, in X192 like the hook.
    function _atSpot(uint256 amount, uint160 s, bool fromToken0, bool up) internal pure returns (uint256) {
        uint256 r = uint256(s) * s;
        (uint256 num, uint256 den) = fromToken0 ? (r, uint256(1) << 192) : (uint256(1) << 192, r);
        return up ? FullMath.mulDivRoundingUp(amount, num, den) : FullMath.mulDiv(amount, num, den);
    }

    /// @notice Extreme specified amounts with an order resting on the side that would fill: 1 atom,
    /// just above int128, 2^200 and type(int256).min, exact in and exact out, both directions.
    /// The order-present swap reverts exactly when the twin does, with the same data, and
    /// otherwise gives the swapper at least the twin's output.
    function test_extremeAmountsBehaveLikeTwin() public {
        int256[6] memory amounts = [
            int256(-1),
            int256(1),
            -int256(uint256(type(uint128).max)) - 1,
            int256(uint256(type(uint128).max)) + 1,
            -int256(1 << 200),
            type(int256).min
        ];
        for (uint256 k; k < 2; ++k) {
            bool zeroForOne = k == 0;
            for (uint256 i; i < amounts.length; ++i) {
                vm.roll(block.number + 1);
                _swap(SwapParams(true, -1e12, _limit(true)));
                SwapParams memory p = SwapParams(zeroForOne, amounts[i], _limit(zeroForOne));
                uint256 snap = vm.snapshotState();
                (bool twinOk, bytes memory twinRet) = _call(p);
                vm.revertToState(snap);
                _post(zeroForOne ? vault2 : vault1, !zeroForOne, zeroForOne ? 1600e6 : 1 ether,
                    zeroForOne ? type(uint128).max : 1);
                (bool ok, bytes memory ret) = _call(p);
                assertEq(ok, twinOk, "same outcome as the twin");
                if (!ok) {
                    assertEq(ret, twinRet, "same revert data as the twin");
                } else {
                    Side memory t = _side(abi.decode(twinRet, (BalanceDelta)), zeroForOne);
                    Side memory g = _side(abi.decode(ret, (BalanceDelta)), zeroForOne);
                    assertGe(g.got, t.got);
                    _hookHoldsNothing();
                }
                vm.revertToState(snap);
            }
        }
    }

    function _call(SwapParams memory p) internal returns (bool ok, bytes memory ret) {
        (ok, ret) = address(this).call(abi.encodeCall(this.swapExternal, (p, bytes(""))));
    }

    /// @notice Price limits already crossed at spot, equal to spot, and at or beyond the bounds:
    /// a full fill would skip Pool.swap's limit checks, so the order must not be used. Both
    /// directions; every case reverts exactly as the twin does and the order is untouched.
    function test_priceLimitsAlreadyCrossedOrOutOfBounds() public {
        vm.roll(block.number + 1);
        _swap(SwapParams(true, -1e12, _limit(true)));
        (uint160 s,,,) = core.getSlot0(pool.toId());
        uint160[4] memory down = [s, s + 1, TickMath.MIN_SQRT_PRICE, TickMath.MIN_SQRT_PRICE - 1];
        uint160[4] memory up = [s, s - 1, TickMath.MAX_SQRT_PRICE, TickMath.MAX_SQRT_PRICE + 1];
        for (uint256 k; k < 2; ++k) {
            bool zeroForOne = k == 0;
            for (uint256 i; i < 4; ++i) {
                SwapParams memory p = SwapParams(zeroForOne, -int256(1e6), zeroForOne ? down[i] : up[i]);
                p.amountSpecified = zeroForOne ? -int256(0.01 ether) : -int256(10e6);
                uint256 snap = vm.snapshotState();
                (bool twinOk, bytes memory twinRet) = _call(p);
                vm.revertToState(snap);
                bool sell0 = !zeroForOne;
                StrategyVault v = zeroForOne ? vault2 : vault1;
                _post(v, sell0, zeroForOne ? 1600e6 : 1 ether, sell0 ? 1 : type(uint128).max);
                uint256 claims = core.balanceOf(address(v), _id(sell0));
                (bool ok, bytes memory ret) = _call(p);
                assertFalse(twinOk, "the plain pool rejects this limit");
                assertEq(ok, twinOk);
                assertEq(ret, twinRet);
                assertEq(core.balanceOf(address(v), _id(sell0)), claims, "order untouched");
                vm.revertToState(snap);
            }
        }
    }

    /// @notice Callers that hold open deltas or an outstanding sync around the swap: pay before
    /// swapping, borrow the output token first, sync the output token and leave it, and two swaps
    /// in one unlock that both fill. Each completes, the router ends with no open delta (the
    /// unlock would revert CurrencyNotSettled otherwise), and the hook holds nothing.
    function test_callersWithOpenDeltasOrSyncsAroundAFill() public {
        vm.roll(block.number + 1);
        _swap(SwapParams(true, -1e12, _limit(true)));
        _post(vault1, true, 1 ether, 1);
        _post(vault2, false, 1600e6, type(uint128).max);
        SwapParams memory buy0 = SwapParams(false, -200e6, _limit(false));
        SwapParams memory buy1 = SwapParams(true, -0.1 ether, _limit(true));
        uint256 snap = vm.snapshotState();

        uint256 c0 = core.balanceOf(address(vault1), _id(true));
        (BalanceDelta d,) = probe.run(ProbeRouter.Mode.PayFirst, pool, buy0, buy0, 500e6);
        assertEq(d.amount1(), -200e6);
        assertLt(core.balanceOf(address(vault1), _id(true)), c0, "filled while the caller had paid first");
        _hookHoldsNothing();

        vm.revertToState(snap);
        (d,) = probe.run(ProbeRouter.Mode.BorrowFirst, pool, buy0, buy0, 0.5 ether);
        assertLt(core.balanceOf(address(vault1), _id(true)), c0, "filled while the caller had borrowed");
        _hookHoldsNothing();

        vm.revertToState(snap);
        (d,) = probe.run(ProbeRouter.Mode.SyncOutputFirst, pool, buy0, buy0, 0);
        assertLt(core.balanceOf(address(vault1), _id(true)), c0, "filled with an outstanding sync");
        _hookHoldsNothing();

        vm.revertToState(snap);
        uint256 v2c1 = core.balanceOf(address(vault2), _id(false));
        (BalanceDelta a, BalanceDelta b) = probe.run(ProbeRouter.Mode.TwoSwaps, pool, buy0, buy1, 0);
        assertGt(a.amount0(), 0);
        assertGt(b.amount1(), 0);
        assertLt(core.balanceOf(address(vault1), _id(true)), c0, "first swap filled vault1");
        assertLt(core.balanceOf(address(vault2), _id(false)), v2c1, "second swap filled vault2");
        _hookHoldsNothing();
    }

    /// @notice hookData is ignored: a 10 kB junk payload gives the same deltas and claims as "".
    function test_hookDataIgnored() public {
        vm.roll(block.number + 1);
        _swap(SwapParams(true, -1e12, _limit(true)));
        _post(vault1, true, 1 ether, 1);
        SwapParams memory p = SwapParams(false, -3000e6, _limit(false));
        uint256 snap = vm.snapshotState();
        BalanceDelta plain = this.swapExternal(p, "");
        uint256 claims = core.balanceOf(address(vault1), _id(true));
        vm.revertToState(snap);
        bytes memory junk = new bytes(10_000);
        for (uint256 i; i < junk.length; ++i) junk[i] = bytes1(uint8(i * 7 + 3));
        BalanceDelta withJunk = this.swapExternal(p, junk);
        assertEq(BalanceDelta.unwrap(withJunk), BalanceDelta.unwrap(plain));
        assertEq(core.balanceOf(address(vault1), _id(true)), claims);
    }

    /// @notice NoOp check, dust: for every input from 1 to 400 atoms in both directions, a swap the
    /// hook takes anything from returns a positive output, and the swapper is never worse than
    /// the twin.
    function test_dustNeverPaysWithoutOutput() public {
        vm.roll(block.number + 1);
        _swap(SwapParams(true, -1e12, _limit(true)));
        uint256 base = vm.snapshotState();
        for (uint256 k; k < 2; ++k) {
            bool zeroForOne = k == 0;
            for (uint256 x = 1; x <= 400; ++x) {
                vm.revertToState(base);
                SwapParams memory p = SwapParams(zeroForOne, -int256(x), _limit(zeroForOne));
                Side memory t = _side(_swap(p), zeroForOne);
                vm.revertToState(base);
                bool sell0 = !zeroForOne;
                StrategyVault v = zeroForOne ? vault2 : vault1;
                _post(v, sell0, zeroForOne ? 1600e6 : 1 ether, sell0 ? 1 : type(uint128).max);
                uint256 claims = core.balanceOf(address(v), _id(sell0));
                Side memory g = _side(_swap(p), zeroForOne);
                assertEq(g.paid, t.paid);
                assertGe(g.got, t.got);
                if (core.balanceOf(address(v), _id(sell0)) != claims) assertGt(g.got, 0, "paid for nothing");
            }
        }
    }
}

/// @dev The end-liquidity guard together with fills on the hook-referenced pair.
contract RefuteGuardWithFillsTest is FlowHookBase, SwapperChecks {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    /// @notice A swap larger than the in-range liquidity reverts LiquidityExhausted with no order;
    /// with a large order resting it is filled in full and succeeds. The guard never turns a
    /// filled swap into a revert, and the curve is untouched.
    function test_fullFillRescuesASwapTheGuardWouldRefuse() public {
        _activateBoth();
        _next(1);
        _swapExact(true, -0.001 ether);
        SwapParams memory p = SwapParams(false, -200_000e6, TickMath.MAX_SQRT_PRICE - 1);
        uint256 snap = vm.snapshotState();
        vm.expectRevert(hookError(address(liquidityHook), IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector));
        router.swap(pool, p, PoolSwapTest.TestSettings(false, false), "");
        vm.revertToState(snap);
        _post(vault1, true, 200 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        (uint160 before,) = _spot();
        BalanceDelta d = router.swap(pool, p, PoolSwapTest.TestSettings(false, false), "");
        (uint160 afterSwap,) = _spot();
        assertEq(afterSwap, before);
        assertEq(d.amount1(), -200_000e6);
        assertGt(d.amount0(), 0);
    }

    /// @notice Partial fill, both directions, remainder through the curve to near each range edge:
    /// whenever the twin ends with liquidity (succeeds), the order-present swap succeeds too and
    /// gives at least the twin's output. Swept over 60 sizes per direction.
    function test_partialFillNeverTripsTheGuardWhereTwinPasses() public {
        _activateBoth();
        _next(1);
        _swapExact(true, -0.001 ether);
        uint256 base = vm.snapshotState();
        uint256 checked;
        for (uint256 k; k < 2; ++k) {
            bool zeroForOne = k == 0;
            for (uint256 j = 1; j <= 60; ++j) {
                vm.revertToState(base);
                int256 amount = zeroForOne ? -int256(j * 0.75 ether) : -int256(j * 1_500e6);
                (bool twinOk, BalanceDelta t) = _attempt(zeroForOne, amount);
                if (!twinOk) continue;
                vm.revertToState(base);
                _post(zeroForOne ? vault2 : vault1, !zeroForOne, zeroForOne ? 3000e6 : 1.5 ether,
                    zeroForOne ? type(uint128).max : 1, uint64(vm.getBlockTimestamp() + 600));
                (bool ok, BalanceDelta g) = _attempt(zeroForOne, amount);
                assertTrue(ok, "order-present swap reverted where the twin passed");
                assertGe(_side(g, zeroForOne).got, _side(t, zeroForOne).got);
                ++checked;
            }
        }
        assertGt(checked, 60);
    }

    function _attempt(bool zeroForOne, int256 amount) internal returns (bool ok, BalanceDelta d) {
        try this.trySwap(zeroForOne, amount) returns (BalanceDelta r) {
            (ok, d) = (true, r);
        } catch {}
    }

    /// @notice A swap that starts in empty ticks (price stranded above vault1 after vault2 exits)
    /// with an order resting that would otherwise fill: the fill is skipped and the swap equals
    /// the twin exactly.
    function test_swapStartingInEmptyTicksWithOrderEqualsTwin() public {
        _strandAboveVault1();
        _next(1);
        uint256 snap = vm.snapshotState();
        BalanceDelta t = _swapExact(true, -0.05 ether);
        vm.revertToState(snap);
        _post(vault1, false, 1000e6, type(uint128).max, uint64(vm.getBlockTimestamp() + 600));
        (, uint256 c1) = _claims(vault1);
        BalanceDelta g = _swapExact(true, -0.05 ether);
        assertEq(BalanceDelta.unwrap(g), BalanceDelta.unwrap(t));
        (, uint256 e1) = _claims(vault1);
        assertEq(e1, c1);
    }

    /// @notice One vault Closed (every share exited): trading stays open, the survivor's order
    /// fills, swaps that stay in its range settle, and the hook holds nothing.
    function test_oneVaultClosedFillsAndSwapsSettle() public {
        _activateBoth();
        _next(1);
        _swapExact(true, -0.001 ether);
        vm.startPrank(investor2);
        vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
        vm.stopPrank();
        assertEq(uint256(vault2.phase()), uint256(VennorTypes.Phase.Closed));
        _next(1);
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        (uint256 c0,) = _claims(vault1);
        BalanceDelta d = _swapExact(false, -3000e6);
        (uint256 e0,) = _claims(vault1);
        assertLt(e0, c0, "the survivor's order filled");
        assertGt(d.amount0(), 0);
        _swapExact(true, -0.5 ether);
        assertEq(core.balanceOf(address(liquidityHook), _id(true)) + core.balanceOf(address(liquidityHook), _id(false)), 0);
    }
}
