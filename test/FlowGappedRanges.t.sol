// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {FlowHookBase, hookError} from "test/FlowHook.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

/// @dev Amendment 2.6 on the hook-referenced pair: the two vaults' ranges are shifted apart with a
/// gap between them, inside the default mandate. vault1's range holds the spot; vault2's lies
/// wholly beyond the gap, above or below, with 17.5% of its value idle in the other token so
/// its base share stays in bounds. An order-present swap is compared with its order-free twin.
contract FlowGappedRangeTest is FlowHookBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    struct Layout {
        bool above;
        int24 aLo;
        int24 aHi;
        int24 bLo;
        int24 bHi;
    }

    struct Case {
        bool zeroForOne;
        bool exactIn;
        StrategyVault orderVault;
        uint256 size;
        uint256 limit;
        uint256 amount;
    }

    enum Result {
        BothSucceed,
        OrderExhaustedTwinSucceeds,
        BothRevert,
        OrderSucceedsTwinReverts
    }

    bytes internal exhausted;

    function setUp() public override {
        super.setUp();
        _activateBoth();
        exhausted = hookError(address(liquidityHook), IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector);
    }

    // ---------------------------------------------------------------- layout

    /// @dev vault1: [center - 60a, center + 60b], holding the spot, sized to the position's own
    /// token ratio. vault2: w spacings wide, g spacings past vault1's upper (above) or lower edge.
    function _layout(uint256 seed) internal returns (Layout memory l) {
        l.above = seed & 1 == 1;
        int24 a = int24(int256(1 + (seed >> 8) % 8));
        int24 bMin = (a + 2) / 3;
        int24 bMax = 3 * a < 8 ? 3 * a : int24(8);
        int24 b = bMin + int24(int256((seed >> 16) % uint256(int256(bMax - bMin + 1))));
        // keep vault1's token0 share at least 20%, above the 15% base floor
        while (_positionBase0Bps(center - 60 * a, center + 60 * b) < 2000) ++b;
        int24 g = int24(int256(1 + (seed >> 24) % 6));
        int24 w = int24(int256(2 + (seed >> 32) % 7));
        (l.aLo, l.aHi) = (center - 60 * a, center + 60 * b);
        (l.bLo, l.bHi) = l.above ? (l.aHi + 60 * g, l.aHi + 60 * (g + w)) : (l.aLo - 60 * (g + w), l.aLo - 60 * g);
        _resize(true, l.aLo, l.aHi, _positionBase0Bps(l.aLo, l.aHi));
        _resize(false, l.bLo, l.bHi, l.above ? 8250 : 1750);
        _next(1);
        (, int24 spot) = _spot();
        assertTrue(spot >= l.aLo && spot < l.aHi, "vault1's range holds the spot");
        assertTrue(l.above ? l.bLo > l.aHi : l.bHi < l.aLo, "the ranges do not overlap");
    }

    /// @dev token0's share of a position's value at the spot, in bps.
    function _positionBase0Bps(int24 lo, int24 hi) internal view returns (uint256) {
        (uint160 s,) = _spot();
        (uint256 price,,) = liquidityHook.read();
        uint256 u0 = SqrtPriceMath.getAmount0Delta(s, TickMath.getSqrtPriceAtTick(hi), 1e24, false);
        uint256 u1 = SqrtPriceMath.getAmount1Delta(TickMath.getSqrtPriceAtTick(lo), s, 1e24, false);
        uint256 v0 = FullMath.mulDiv(u0, price, 1e18);
        return v0 * 10_000 / (v0 + u1);
    }

    /// @dev Re-ranges a vault through executeSingle, trading at the reference so token0 holds
    /// `base0Bps` of its value; the test contract is the solver.
    function _resize(bool first, int24 lo, int24 hi, uint256 base0Bps) internal {
        StrategyVault v = first ? vault1 : vault2;
        (uint256 price,,) = liquidityHook.read();
        (uint256 a0, uint256 a1) = v.totalAssets();
        uint256 v0 = FullMath.mulDiv(a0, price, 1e18);
        uint256 t0 = (v0 + a1) * base0Bps / 10_000;
        bool sell0 = v0 > t0;
        uint256 amount = sell0 ? FullMath.mulDiv(v0 - t0, 1e18, price) : t0 - v0;
        if (sell0 && amount < 1e12) amount = 1e12;
        if (!sell0 && amount < 1e3) amount = 1e3;
        uint256 pay = sell0
            ? FullMath.mulDivRoundingUp(amount, price, 1e18)
            : FullMath.mulDivRoundingUp(amount, 1e18, price);
        PairClearinghouse.Intent memory it = intent(first, sell0, amount, pay);
        (it.lower, it.upper) = (lo, hi);
        it.minPriceWad = price * 999 / 1000;
        it.maxPriceWad = price * 1001 / 1000 + 1;
        it.validAfter = uint64(vm.getBlockTimestamp());
        it.deadline = uint64(vm.getBlockTimestamp() + 600);
        clearing.executeSingle(it, sign(it, first ? MANAGER_KEY_1 : MANAGER_KEY_2), PairClearinghouse.SingleFillPlan(pay, 0));
        VennorTypes.Position memory p = v.position();
        assertEq(p.lower, lo);
        assertEq(p.upper, hi);
        assertGt(p.liquidity, 0);
    }

    // ---------------------------------------------------------------- probes

    function _swapOutcome(bool zeroForOne, int256 specified)
        internal
        returns (bool ok, BalanceDelta delta, bytes memory err)
    {
        try this.trySwap(zeroForOne, specified) returns (BalanceDelta d) {
            (ok, delta) = (true, d);
        } catch (bytes memory e) {
            err = e;
        }
    }

    /// @dev True when the order-free swap succeeds and ends inside vault1's range.
    function _staysInside(Layout memory l, bool zeroForOne, bool exactIn, uint256 r) internal returns (bool inside) {
        uint256 snap = vm.snapshotState();
        (bool ok,,) = _swapOutcome(zeroForOne, exactIn ? -int256(r) : int256(r));
        if (ok) {
            (, int24 tick) = _spot();
            inside = zeroForOne ? tick >= l.aLo : tick < l.aHi;
        }
        vm.revertToStateAndDelete(snap);
    }

    /// @dev The least amount, swapped toward the gap from this state, that does not end inside
    /// vault1's range: the amount that runs out exactly on the edge facing the gap.
    function _edgeAmount(Layout memory l, bool exactIn) internal returns (uint256 lo) {
        bool zeroForOne = !l.above;
        lo = 1;
        uint256 hi = zeroForOne == exactIn ? 100 ether : 200_000e6;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (_staysInside(l, zeroForOne, exactIn, mid)) lo = mid + 1;
            else hi = mid;
        }
    }

    /// @dev What the resting order takes from a swap larger than it: the input it is paid (exact
    /// in) or the output it gives (exact out). Read from OrderFilled on a swap stopped by its
    /// price limit one sqrt unit inside vault1's edge.
    function _fillTaken(Layout memory l, Case memory c) internal returns (uint256 taken) {
        uint256 snap = vm.snapshotState();
        uint160 limit = c.zeroForOne
            ? TickMath.getSqrtPriceAtTick(l.aLo) + 1
            : TickMath.getSqrtPriceAtTick(l.aHi) - 1;
        int256 huge = c.zeroForOne == c.exactIn ? int256(100 ether) : int256(200_000e6);
        vm.recordLogs();
        router.swap(pool, SwapParams(c.zeroForOne, c.exactIn ? -huge : huge, limit), PoolSwapTest.TestSettings(false, false), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(liquidityHook) && logs[i].topics[0] == VennorHook.OrderFilled.selector) {
                (uint256 sold, uint256 bought) = abi.decode(logs[i].data, (uint256, uint256));
                taken += c.exactIn ? bought : sold;
            }
        }
        vm.revertToStateAndDelete(snap);
    }

    // ---------------------------------------------------------------- the comparison

    /// @dev The order-present swap against its twin. Both succeed: the swapper is never worse off,
    /// to the atom. The order-present swap reverts only with LiquidityExhausted or with the
    /// twin's own revert.
    function _compare(Case memory c) internal returns (Result) {
        int256 specified = c.exactIn ? -int256(c.amount) : int256(c.amount);
        uint256 snap = vm.snapshotState();
        vm.prank(address(c.orderVault));
        liquidityHook.clearOrder();
        (bool twinOk, BalanceDelta twin, bytes memory twinErr) = _swapOutcome(c.zeroForOne, specified);
        vm.revertToState(snap);
        (bool ok, BalanceDelta got, bytes memory err) = _swapOutcome(c.zeroForOne, specified);
        vm.revertToStateAndDelete(snap);
        if (ok && twinOk) {
            (int128 gotIn, int128 gotOut) = c.zeroForOne ? (got.amount0(), got.amount1()) : (got.amount1(), got.amount0());
            (int128 twinIn, int128 twinOut) =
                c.zeroForOne ? (twin.amount0(), twin.amount1()) : (twin.amount1(), twin.amount0());
            if (c.exactIn) {
                assertEq(gotIn, twinIn, "exact in: the same input");
                assertGe(gotOut, twinOut, "exact in: at least the twin's output");
            } else {
                assertEq(gotOut, twinOut, "exact out: the same output");
                assertGe(gotIn, twinIn, "exact out: at most the twin's input");
            }
            return Result.BothSucceed;
        }
        if (!ok) {
            bool isExhausted = keccak256(err) == keccak256(exhausted);
            assertTrue(
                isExhausted || (!twinOk && keccak256(err) == keccak256(twinErr)),
                "the order-present swap reverts only with LiquidityExhausted or the twin's revert"
            );
            return twinOk ? Result.OrderExhaustedTwinSucceeds : Result.BothRevert;
        }
        return Result.OrderSucceedsTwinReverts;
    }

    /// @dev Rests one order on the side the swap buys, then sizes the swap: at random, or (when
    /// `edge` is set and the swap heads for the gap) so that what is left after the fill is
    /// `edgeAmount + delta`.
    function _case(Layout memory l, uint256 seed, bool toward, bool exactIn, bool edge, uint256 edgeAmount, int256 delta)
        internal
        returns (Case memory c)
    {
        c.zeroForOne = toward ? !l.above : l.above;
        c.exactIn = exactIn;
        c.orderVault = seed & 1 == 0 ? vault1 : vault2;
        bool sell0 = !c.zeroForOne;
        c.size = sell0 ? bound(seed >> 8, 1e12, 5 ether) : bound(seed >> 8, 1e3, 10_000e6);
        (uint160 s,) = _spot();
        uint256 p = _priceWad(s);
        bool loose = edge || (seed >> 100) & 1 == 0;
        if (loose) c.limit = sell0 ? 1 : type(uint128).max;
        else if (c.zeroForOne) c.limit = FullMath.mulDiv(p, 9940 + (seed >> 108) % 120, 10_000);
        else c.limit = FullMath.mulDiv(p, 9970 + (seed >> 108) % 120, 10_000);
        if (c.limit == 0) c.limit = 1;
        _post(c.orderVault, sell0, c.size, c.limit, uint64(vm.getBlockTimestamp() + 600));
        if (edge) {
            int256 x = int256(_fillTaken(l, c) + edgeAmount) + delta;
            c.amount = x < 1 ? 1 : uint256(x);
        } else {
            c.amount = c.zeroForOne == exactIn ? bound(seed >> 128, 1, 30 ether) : bound(seed >> 128, 1, 60_000e6);
        }
    }

    // ---------------------------------------------------------------- tests

    /// @dev Amendment 2.6, the properties: a random gapped layout, one resting order, one swap.
    /// A quarter of the runs size the swap so the remainder lands within two atoms of the edge
    /// facing the gap; the rest draw the amount at random.
    function testFuzz_gappedRangesOrderNeverWorseThanTwin(uint256 layoutSeed, uint256 caseSeed) public {
        Layout memory l = _layout(uint256(keccak256(abi.encode(layoutSeed))));
        uint256 h = uint256(keccak256(abi.encode(caseSeed)));
        bool edge = h % 4 == 0;
        bool exactIn = (h >> 2) & 1 == 1;
        bool toward = edge || (h >> 3) & 1 == 1;
        int256 delta = int256((h >> 4) % 5) - 2;
        uint256 edgeAmount = edge ? _edgeAmount(l, exactIn) : 0;
        Case memory c = _case(l, h, toward, exactIn, edge, edgeAmount, delta);
        _compare(c);
    }

    /// @dev How often the order-present swap reverts LiquidityExhausted where the twin succeeds,
    /// over 16 random layouts and 8 swaps each: per layout and exactness, one swap drawn at
    /// random and three sized so the remainder is the edge amount, one atom less, one atom more.
    function test_gappedRangesEdgeRevertCount() public {
        uint256[4][4] memory counts;
        uint256 base = vm.snapshotState();
        for (uint256 i; i < 16; ++i) {
            vm.revertToState(base);
            Layout memory l = _layout(uint256(keccak256(abi.encode("gapped layout", i))));
            uint256[2] memory edges = [_edgeAmount(l, true), _edgeAmount(l, false)];
            for (uint256 j; j < 8; ++j) {
                uint256 seed = uint256(keccak256(abi.encode("gapped case", i, j)));
                bool exactIn = j < 4;
                uint256 mode = j % 4;
                bool toward = mode != 0 || seed >> 255 == 1;
                int256 delta = mode == 2 ? int256(-1) : mode == 3 ? int256(1) : int256(0);
                uint256 snap = vm.snapshotState();
                Case memory c = _case(l, seed, toward, exactIn, mode != 0, edges[exactIn ? 0 : 1], delta);
                ++counts[mode][uint256(_compare(c))];
                vm.revertToStateAndDelete(snap);
            }
        }
        string[4] memory modes = ["random amount", "remainder = edge amount", "remainder = edge amount - 1", "remainder = edge amount + 1"];
        for (uint256 m; m < 4; ++m) {
            emit log_string(
                string.concat(
                    modes[m], " (of 32): both succeed ", vm.toString(counts[m][0]), ", order-present LiquidityExhausted where the twin succeeds ",
                    vm.toString(counts[m][1]), ", both revert ", vm.toString(counts[m][2]), ", only the twin reverts ", vm.toString(counts[m][3])
                )
            );
        }
        assertEq(counts[1][1], 32, "every remainder that ends on the edge facing the gap reverts while the twin crosses");
        assertEq(counts[2][1] + counts[3][1], 0, "one atom either side of it does not");
    }

    /// @dev Amendment 2.6's stated limit, one concrete case. vault1 holds [center - 240,
    /// center + 240] around the spot; vault2 holds [center + 360, center + 600], a 120-tick gap
    /// above. vault2 rests 0.5 token0. An exact-in one-for-zero swap of X USDC is sized so that
    /// after the fill takes its share, the rest runs out exactly at center + 240: the swap ends
    /// with no in-range liquidity and the guard reverts, while the twin's full X carries it
    /// across the gap into vault2's range.
    function test_gappedRangePartialFillEndingAtTheEdgeRevertsWhereTheTwinCrossesTheGap() public {
        Layout memory l;
        l.above = true;
        (l.aLo, l.aHi, l.bLo, l.bHi) = (center - 240, center + 240, center + 360, center + 600);
        _resize(true, l.aLo, l.aHi, _positionBase0Bps(l.aLo, l.aHi));
        _resize(false, l.bLo, l.bHi, 8250);
        _next(1);
        uint256 edgeAmount = _edgeAmount(l, true);
        Case memory c;
        (c.zeroForOne, c.exactIn, c.orderVault, c.size, c.limit) = (false, true, vault2, 0.5 ether, 1);
        _post(vault2, true, c.size, c.limit, uint64(vm.getBlockTimestamp() + 600));
        uint256 paid = _fillTaken(l, c);
        c.amount = paid + edgeAmount;
        emit log_named_decimal_uint("edge amount: exact-in USDC that ends exactly on center + 240", edgeAmount, 6);
        emit log_named_decimal_uint("the order's share of the input (0.5 token0 at spot)", paid, 6);
        emit log_named_decimal_uint("swap size", c.amount, 6);

        // the remainder alone, with no order, ends on the edge and reverts; one atom less stays inside
        uint256 snap = vm.snapshotState();
        vm.prank(address(vault2));
        liquidityHook.clearOrder();
        (bool okEdge,, bytes memory errEdge) = _swapOutcome(false, -int256(edgeAmount));
        assertFalse(okEdge);
        assertEq(errEdge, exhausted, "the edge amount alone ends with no in-range liquidity");
        assertTrue(_staysInside(l, false, true, edgeAmount - 1), "one atom less ends inside vault1's range");
        // the twin: the whole swap crosses the gap and ends in vault2's range
        BalanceDelta twin = _swapExact(false, -int256(c.amount));
        (, int24 twinTick) = _spot();
        assertTrue(twinTick >= l.bLo && twinTick < l.bHi, "the twin ends inside vault2's range");
        emit log_named_decimal_int("twin: token0 out", twin.amount0(), 18);
        vm.revertToState(snap);

        // with the order: the fill takes its share, the rest ends on the edge, the guard reverts
        (bool ok,, bytes memory err) = _swapOutcome(false, -int256(c.amount));
        assertFalse(ok, "the order-present swap reverts");
        assertEq(err, exhausted, "with LiquidityExhausted");
        assertEq(uint256(_compare(c)), uint256(Result.OrderExhaustedTwinSucceeds));
        // one atom more and the order-present swap crosses too
        c.amount += 1;
        assertEq(uint256(_compare(c)), uint256(Result.BothSucceed));
    }
}
