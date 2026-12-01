// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {FlowHookBase} from "test/FlowHook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";

/// @dev Round 2 fresh review. Copied from the reviewer's worktree (r2-review,
/// test/review2/Review2.t.sol).

/// @dev External-oracle pair (reference fixed at QUOTE) with a separate trader.
abstract contract Review2ExternalBase is NativeFixture {
    PoolSwapTest internal router;
    address internal trader = address(0x7777);

    function _setUpTrader() internal {
        router = new PoolSwapTest(core);
        coin0.mint(trader, 1000 ether);
        coin1.mint(trader, 2_000_000e6);
        vm.startPrank(trader);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _swap(bool zeroForOne, int256 amount) internal returns (BalanceDelta d) {
        vm.prank(trader);
        d = router.swap(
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
}

/// @dev The external-oracle fixture before its first swap: both vaults active, trading not open.
contract Review2ExternalLatchTest is Review2ExternalBase {
    function setUp() public override {
        _setUpActive();
        _setUpTrader();
    }

    /// @dev Spec: the design says the swap path calls only the PoolManager. Until trading is latched
    /// open, each swap's beforeSwap reads both vaults (phase, mandate, openConsentUntil).
    function test_statedLimit_latchingSwapReadsBothVaults() public {
        (,,, bool openBefore) = liquidityHook.mark();
        assertFalse(openBefore);
        vm.startStateDiffRecording();
        _swap(true, -0.01 ether);
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        uint256 vaultCalls;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            if (a.accessor != address(liquidityHook) || uint8(a.kind) > uint8(VmSafe.AccountAccessKind.StaticCall)) {
                continue;
            }
            if (a.account == address(vault1) || a.account == address(vault2)) ++vaultCalls;
        }
        console2.log("hook calls into the vaults during the latching swap", vaultCalls);
        assertGt(vaultCalls, 0);
    }
}

contract Review2ExternalTest is Review2ExternalBase {
    function setUp() public override {
        super.setUp();
        _setUpTrader();
    }

    /// @dev Missing behaviour 1. A vault selling token1 buys token0, so its hook limit is the lower of
    /// the reference and the curator's signed maximum price. No existing test opens a token1-selling
    /// flow whose signed rate is tighter than the reference: replacing that limit with the reference
    /// passes the whole suite.
    function test_Review_signedRateBindsATokenOneSellingOrder() public {
        uint256 snap = vm.snapshotState();
        // control: a signed maximum above the reference leaves the reference as the limit
        PairClearinghouse.Intent memory loose = intent(false, false, 2000e6, 0.99 ether);
        clearing.openFlow(loose, signFlow(loose, MANAGER_KEY_2));
        (,,, uint256 looseLimit) = liquidityHook.orders(1);
        assertEq(looseLimit, QUOTE, "the reference is the limit");
        _swap(true, -0.1 ether);
        (, uint256 c1) = _claims(vault2);
        assertLt(c1, 2000e6, "control: the order fills at spot less the fee, about 1,994");
        vm.revertToState(snap);

        // the curator signed at most 1,990 token1 per token0
        PairClearinghouse.Intent memory tight = intent(false, false, 1990e6, 1 ether);
        clearing.openFlow(tight, signFlow(tight, MANAGER_KEY_2));
        _swap(true, -0.1 ether);
        (, c1) = _claims(vault2);
        assertEq(c1, 1990e6, "no fill above the curator's signed price");
        (,,, uint256 limit) = liquidityHook.orders(1);
        assertEq(limit, 1990e6, "the signed rate, tighter than the reference");
    }


    /// @dev Spec: Amendment 2.7 says flows are not bound by minRebalanceInterval, and the Open
    /// paragraph lists no interval check, but openFlow refuses TooSoon after a settlement.
    function test_statedLimit_R2_openFlowWaitsOutTheRebalanceIntervalAfterASettlement() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(2000e6, 0));
        PairClearinghouse.Intent memory f = intent(true, true, 1 ether, 1990e6);
        f.nonce = 2;
        bytes memory sig = signFlow(f, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.TooSoon.selector);
        clearing.openFlow(f, sig);
        vm.warp(vm.getBlockTimestamp() + policy.minRebalanceInterval);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        clearing.openFlow(f, sig);
        (bool open,,,,,) = vault1.flow();
        assertTrue(open);
    }

    /// @dev Added by the round 2 fixer, for R2-1's options. The limit is the oracle price QUOTE and
    /// the pool starts at QUOTE. A remainder r worth k atoms plus a fraction needs
    /// ceil(r * limit) = k + 1 and pays about floor(k * 1000 / 997), which is k while 3k < 997.
    /// So remainders worth 2 to 332 atoms fail their limit and stay, like the sub-atom one, while
    /// 333 and 400 fill. Clearing only an order whose whole remainder pays 0 would not reach these.
    function test_statedLimit_R2_remainderWorthAFewAtomsFailsItsLimitByRounding() public {
        uint256[6] memory atoms = [uint256(2), 10, 100, 332, 333, 400];
        bool[6] memory stays = [true, true, true, true, false, false];
        uint256 clean = vm.snapshotState();
        for (uint256 i; i < atoms.length; ++i) {
            vm.revertToState(clean);
            uint256 r = atoms[i] * 5e8 + 1;
            PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
            clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
            (,,, uint256 limit) = liquidityHook.orders(0);
            assertEq(limit, QUOTE, "the reference is the limit");
            _swap(false, int256(1 ether - r));
            (uint256 c0,) = _claims(vault1);
            assertEq(c0, r);
            _swap(false, -1000e6);
            (c0,) = _claims(vault1);
            (bool active,,,) = liquidityHook.orders(0);
            console2.log(c0 == r ? "remainder stays, atoms of token1" : "remainder fills, atoms of token1", atoms[i]);
            assertEq(c0 == r && active, stays[i]);
        }
    }
}

/// @dev Vault1's mandate drops the idle cap to the whole vault and keeps its base share
/// between 40% and 60%, so only the as-if-filled check at open can refuse a large order.
contract Review2BaseBoundsTest is NativeFixture {
    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        if (!first) return m;
        m.maxIdleBps = 10_000;
        m.minBaseValueBps = 4000;
        m.maxBaseValueBps = 6000;
    }

    /// @dev Missing behaviour 2. openFlow checks the base-value bounds as if the order filled in
    /// full at the reference. Deleting that check passes the whole suite.
    function test_Review_openRefusesAnOrderThatFullyFilledLeavesTheBaseBounds() public {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 base = a0 * QUOTE / 1e18;
        uint256 baseBps = base * 10_000 / (base + a1);
        assertGt(baseBps, 4900);
        assertLt(baseBps, 5100);

        // selling 5 of about 20 token0 would leave about 37.5% base, under the 40% floor
        PairClearinghouse.Intent memory down = intent(true, true, 5 ether, 9950e6);
        bytes memory sig = signFlow(down, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
        clearing.openFlow(down, sig);

        // buying 5 token0 with 10,000 token1 would leave about 62.5% base, over the 60% cap
        PairClearinghouse.Intent memory up = intent(true, false, 10_000e6, 4.95 ether);
        sig = signFlow(up, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
        clearing.openFlow(up, sig);

        // a 1 token0 order stays inside the bounds and opens
        PairClearinghouse.Intent memory small = intent(true, true, 1 ether, 1990e6);
        clearing.openFlow(small, signFlow(small, MANAGER_KEY_1));
        (bool open,,,,,) = vault1.flow();
        assertTrue(open);
    }
}

/// @dev Vault1's range sits above spot, so its position is all token0, and its mandate lets it
/// hold everything idle (the layout of FlowSeedTest).
contract Review2EmptyPositionTest is NativeFixture {
    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        if (!first) return m;
        m.initialLower = center + 60;
        m.initialUpper = center + 1260;
        m.maxIdleBps = 10_000;
        m.minBaseValueBps = 0;
        m.maxBaseValueBps = 10_000;
    }

    function _escrowAllToken0() internal returns (uint256 a0) {
        (a0,) = vault1.totalAssets();
        PairClearinghouse.Intent memory a = intent(true, true, a0, a0 * QUOTE / 1e18 * 99 / 100);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        assertEq(vault1.position().liquidity, 0, "nothing was left to re-add");
        (bool open,,,,,) = vault1.flow();
        assertTrue(open);
    }

    /// @dev R2-2, inverted. Once a flow escrowed all of the token the position held, the vault
    /// keeps its range with zero liquidity. The next openFlow opens without a settlement first: it
    /// leaves the empty position alone, escrows from the wallet and re-adds the rest at the range.
    function test_openFlowOpensAfterAFlowEmptiedThePosition() public {
        _escrowAllToken0();
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        VennorTypes.Position memory kept = vault1.position();
        assertEq(kept.liquidity, 0, "the range is kept with no liquidity");
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        PairClearinghouse.Intent memory b = intent(true, true, 1 ether, 1990e6);
        b.nonce = 2;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        (bool open,,, uint256 sellStart,,) = vault1.flow();
        assertTrue(open);
        assertEq(sellStart, 1 ether);
        VennorTypes.Position memory p = vault1.position();
        assertEq(p.lower, kept.lower);
        assertEq(p.upper, kept.upper);
        assertGt(p.liquidity, 0, "the rest is re-added at the same range");
        (uint256 u0, uint256 u1) = vault1.totalAssets();
        assertApproxEqAbs(u0, t0, 2, "the open moves no value");
        assertApproxEqAbs(u1, t1, 2, "the open moves no value");
        (bool active,,,) = liquidityHook.orders(0);
        assertTrue(active, "the order rests");
    }

    /// @dev Missing behaviour, extra: an exit with a flow open and no position liquidity must still
    /// take the unlock path and sweep the claims. Dropping `|| flow.open` from exit passes the suite;
    /// it would pay the exiter only the wallet, here nothing of token0.
    function test_Review_exitWithAFlowOpenAndAnEmptyPositionPaysTheClaims() public {
        uint256 a0 = _escrowAllToken0();
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        assertEq(t0, a0, "all token0 sits in the escrow");
        vm.prank(investor1);
        (uint256 out0, uint256 out1) = vault1.exit(0.5 ether, investor1, 0, 0);
        assertEq(out0, t0 / 2, "half the escrowed token0");
        assertApproxEqAbs(out1, t1 / 2, 1);
        (bool open,,,,,) = vault1.flow();
        assertFalse(open, "the exit closed the flow");
    }
}

/// @dev Hook-referenced pair, orders rested directly as openFlow does.
contract Review2HookTest is FlowHookBase {
    /// @dev Missing behaviour 3. A token1 seller wants a low price: a zeroForOne swap may fill it only
    /// while spot is no higher than the block's mark. The only existing tests of the in-block push are
    /// for token0 sellers; deleting `spot > m.tick` passes the whole suite.
    function test_Review_tokenOneSellerNotFilledAfterAnInBlockPushUp() public {
        _activateBoth();
        _next(1);
        _post(vault2, false, 4000e6, type(uint128).max, uint64(vm.getBlockTimestamp() + 600));
        uint256 snap = vm.snapshotState();
        _swapExact(true, -0.1 ether);
        (, uint256 c1) = _claims(vault2);
        assertLt(c1, 4000e6, "control: fills without the push");
        vm.revertToState(snap);

        // push the price up first in the same block; the order is on the same side and stays out of it
        _swapExact(false, -2000e6);
        (, int24 spot) = _spot();
        (int24 markTick,,,) = _mark();
        assertGt(spot, markTick);
        _swapExact(true, -0.1 ether);
        (, c1) = _claims(vault2);
        assertEq(c1, 4000e6, "no fill above the block's opening price");
    }

    /// @dev The input that buys exactly `cap` token0 at the fill's rounding, for a token1-paying swapper.
    function _paidForCap(uint256 cap) internal view returns (uint256) {
        (uint160 s,) = _spot();
        uint256 value1 = FullMath.mulDiv(cap, uint256(s) * s, uint256(1) << 192);
        return FullMath.mulDiv(value1, 1_000_000, 997_000);
    }

    function _filledAndTwin(int256 amount) internal returns (BalanceDelta filled, BalanceDelta twin) {
        uint256 snap = vm.snapshotState();
        filled = _swapExact(false, amount);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 0, "the order was exhausted");
        vm.revertToState(snap);
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        twin = _swapExact(false, amount);
        vm.revertToState(snap);
    }

    /// @dev Checked and held. A swap a few atoms past what exhausts the order leaves those atoms to
    /// the curve, which rounds its fee and output again. The random-amount fuzz almost never lands on
    /// this boundary; here exact input `paid + k` and exact output `cap + j` are compared with the
    /// order-free twin, to the atom.
    function test_Review_swapJustPastTheOrderNeverWorseThanTheTwin() public {
        _activateBoth();
        _next(1);
        uint256[5] memory caps = [uint256(1e12), 1e12 + 123_456_789, 7e12 + 987_654_321, 3e15 + 1, 0.37 ether + 5];
        uint256 clean = vm.snapshotState();
        uint256 cases;
        for (uint256 i; i < caps.length; ++i) {
            vm.revertToState(clean);
            _post(vault1, true, caps[i], 1, uint64(vm.getBlockTimestamp() + 600));
            uint256 paid = _paidForCap(caps[i]);
            for (uint256 k = 1; k <= 4; ++k) {
                (BalanceDelta filled, BalanceDelta twin) = _filledAndTwin(-int256(paid + k));
                assertEq(filled.amount1(), twin.amount1(), "same input");
                assertGe(filled.amount0(), twin.amount0(), "exact in: at least the twin's output");
                ++cases;
            }
            uint256[4] memory extra = [uint256(1), 7, 4e8, 1e9 + 3];
            for (uint256 j; j < extra.length; ++j) {
                (BalanceDelta filled, BalanceDelta twin) = _filledAndTwin(int256(caps[i] + extra[j]));
                assertEq(filled.amount0(), twin.amount0(), "same output");
                assertGe(filled.amount1(), twin.amount1(), "exact out: at most the twin's input");
                ++cases;
            }
        }
        assertEq(cases, 40);
    }

    function _gasOfSwaps(uint256 n) internal returns (uint256 used) {
        for (uint256 i; i < n; ++i) {
            _next(12);
            uint256 g = gasleft();
            _swapExact(false, -1000e6);
            used += g - gasleft();
        }
    }

    /// @dev Low: an order whose remaining allowance is worth less than one atom after rounding can
    /// never pass its limit and is never cleared, since only a zero allowance or a past deadline
    /// clears an order. A swapper leaves such a remainder with one exact-output swap, and from then
    /// on every opposite-direction swap pays the fill attempt until the curator closes the flow.
    function test_statedLimit_R2_dustRemainderNeverFillsNeverClearsAndTaxesEverySwap() public {
        _activateBoth();
        _next(1);
        _post(vault1, true, 1 ether, 1, uint64(vm.getBlockTimestamp() + 7 days));
        // a stranger buys all but 4e8 wei: worth 0.8 of a token1 atom
        _swapExact(false, int256(1 ether - 4e8));
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 4e8);
        uint256 snap = vm.snapshotState();
        uint256 withOrder = _gasOfSwaps(5);
        (c0,) = _claims(vault1);
        assertEq(c0, 4e8, "never filled");
        assertTrue(_order(0), "never cleared");
        vm.revertToState(snap);
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        uint256 without = _gasOfSwaps(5);
        console2.log("gas per swap with the dead order", withOrder / 5);
        console2.log("gas per swap without it", without / 5);
        console2.log("extra gas per swap", (withOrder - without) / 5);
        assertGt(withOrder, without);
    }

    /// @dev R2-1 through the real openFlow, whose limit is the reference: which remainders a
    /// stranger's exact-output swap can leave that the next ordinary swap neither fills nor clears.
    function test_statedLimit_R2_dustRemainderThroughOpenFlowNeverFillsNorClears() public {
        _activateBoth();
        _next(1);
        uint256[6] memory rest = [uint256(4e8), 1e9 + 7, 1e10 + 3, 1e11 + 7, 3e11 + 1, 1e12 + 3];
        uint256 clean = vm.snapshotState();
        uint256 stuck;
        for (uint256 i; i < rest.length; ++i) {
            vm.revertToState(clean);
            PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
            (uint256 price,,) = liquidityHook.read();
            a.minPriceWad = price * 999 / 1000;
            a.maxPriceWad = price * 1001 / 1000 + 1;
            clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
            (,,, uint256 limit) = liquidityHook.orders(0);
            assertEq(limit, price, "the reference is the limit");
            _swapExact(false, int256(1 ether - rest[i]));
            (uint256 c0,) = _claims(vault1);
            assertEq(c0, rest[i]);
            _next(12);
            _swapExact(false, -1000e6);
            (c0,) = _claims(vault1);
            bool left = c0 == rest[i] && _order(0);
            console2.log(left ? "remainder stays, wei" : "remainder fills, wei", rest[i]);
            if (left) ++stuck;
        }
        assertGt(stuck, 0);
    }

    function _attempt(SwapParams memory p, uint256 g) internal returns (bool ok, bool filled) {
        (uint256 a0,) = _claims(vault1);
        try router.swap{gas: g}(pool, p, PoolSwapTest.TestSettings(false, false), "") {
            ok = true;
        } catch {}
        (uint256 c0,) = _claims(vault1);
        filled = c0 != a0;
    }

    /// @dev Amendment 2.1 acceptance tests 1 and 2, which the suite no longer has. With L the least
    /// gas at which the order-present swap succeeds: limits below L fail, L itself fills, and every
    /// limit from L to 1.5 L, every 250 gas, succeeds and fills.
    function test_Review_successIsMonotoneInGasAndTheLeastGasFills() public {
        _activateBoth();
        _next(1);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 600);
        _post(vault1, true, 0.2 ether, 1, deadline);
        _post(vault2, true, 0.2 ether, 1, deadline);
        SwapParams memory p = SwapParams(false, -2000e6, TickMath.MAX_SQRT_PRICE - 1);
        uint256 snap = vm.snapshotState();
        uint256 lo = 30_000;
        uint256 hi = 3_000_000;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            vm.revertToState(snap);
            (bool success,) = _attempt(p, mid);
            if (success) hi = mid;
            else lo = mid + 1;
        }
        uint256 least = lo;
        console2.log("least gas, two orders resting", least);
        uint256[3] memory below = [least - 1, least - 250, least * 3 / 4];
        for (uint256 i; i < below.length; ++i) {
            vm.revertToState(snap);
            (bool success,) = _attempt(p, below[i]);
            assertFalse(success, "fails below L");
        }
        uint256 samples;
        for (uint256 g = least; g <= least * 3 / 2; g += 250) {
            vm.revertToState(snap);
            (bool ok, bool filled) = _attempt(p, g);
            assertTrue(ok, string.concat("reverted at gas ", vm.toString(g)));
            assertTrue(filled, string.concat("not filled at gas ", vm.toString(g)));
            ++samples;
        }
        console2.log("limits sampled from L to 1.5 L", samples);
    }

    /// @dev Low: the same tax from an order whose limit no fill can reach, which the curator signs.
    function test_statedLimit_R2_unreachableLimitOrderTaxesEverySwap() public {
        _activateBoth();
        _next(1);
        _post(vault1, true, 1 ether, type(uint128).max, uint64(vm.getBlockTimestamp() + 7 days));
        uint256 snap = vm.snapshotState();
        uint256 withOrder = _gasOfSwaps(5);
        assertTrue(_order(0));
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether);
        vm.revertToState(snap);
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        uint256 without = _gasOfSwaps(5);
        console2.log("extra gas per swap, unreachable limit", (withOrder - without) / 5);
        assertGt(withOrder, without);
    }
}
