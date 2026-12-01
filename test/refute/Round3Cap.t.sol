// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {CapPairFixture} from "test/refute/RefuteRound2Hook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev Amendment 3.1's property as a fuzz beside the grids. On a hook-referenced pair at the
/// factory's cap (fee / 100 - 1 ticks), the holder of vault1's signed recentre pushes spot, settles
/// it with executeSingle at the hook's reference, and pushes spot back to the honest price, all in
/// one block. vault1's value at the pre-push honest price must not fall. The same rebalance settled
/// without the push in the same block is the control: the hook's reference is the price of the
/// reference tick's floor, so a rebalance that sells token0 while the honest price sits higher in
/// that tick already loses against the honest price with no push at all (pinned below as
/// test_statedLimit_R3_*). Where the control is negative the property is checked against it.
///
/// The generator is biased toward the shapes Amendment 3.1 names: a new range edge between the
/// reference and the pushed spot (upward and its downward mirror), single-sided ranges, ranges that
/// straddle the reference and ranges anywhere the mandate allows; the honest price at the bottom wei,
/// the top wei or inside its tick; the push to the largest admitted displacement, one wei inside it,
/// one wei past it (the reference check refuses those) or anywhere short of it; vault1's old position
/// in or out of range; a rebalance aimed at the new range's token ratio, with jitter.
abstract contract CapFuzzBase is CapPairFixture {
    struct Case {
        uint256 shape;
        bool up;
        int24 ref;
        int24 lower;
        int24 upper;
        uint160 honestSqrt;
        uint160 pushTo;
        uint160 extreme;
    }

    struct Res {
        bool controlOk;
        bool attackOk;
        bytes4 reason;
        int256 control;
        int256 change;
        int256 before;
        uint256 shape;
        bool pushedUp;
        bool pushedDown;
        bool atExtreme;
        bool edgeBetween;
        bool singleSided;
        bool oldInRange;
        bool sell0;
        int256 tolerance;
        int256 leg;
        bool wide;
    }

    struct Tally {
        uint256 accepted;
        uint256 refused;
        uint256 controlRefused;
        uint256 pushOnly;
        int256 leastPushOnly;
        int256 leastPushOnlyNet;
        int256 worstLegGap;
        uint256 refusedReference;
        uint256 refusedInventory;
        uint256 refusedOther;
        uint256 up;
        uint256 down;
        uint256 noPush;
        uint256 atExtreme;
        uint256 edgeBetween;
        uint256 singleSided;
        uint256 oldIn;
        uint256 oldOut;
        uint256 sell0;
        uint256 sell1;
        uint256 wide;
        uint256 controlNegative;
        uint256 pushBelowControl;
        uint256 belowStrict;
        int256 leastChange;
        int256 leastChangeBefore;
        int256 leastNet;
    }

    uint256 internal honestPrice;
    uint160 internal honestSqrt;

    function _word(uint256 seed, uint256 k) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, k)));
    }

    function _floor(int24 t) internal view returns (int24 a) {
        a = t / spacing * spacing;
        if (a > t) a -= spacing;
    }

    function _width(uint256 seed) internal view returns (int24) {
        uint256 w = _word(seed, 8);
        int24 minW = policy.minWidth;
        uint256 steps = w % 2 == 0 ? 10 : uint256(int256((policy.maxWidth - minW) / spacing));
        return minW + spacing * int24(int256((w >> 8) % (steps + 1)));
    }

    function _case(uint256 seed) internal view returns (Case memory c) {
        c.shape = _word(seed, 0) % 4;
        uint256 w1 = _word(seed, 1);
        int24 off = int24(int256(w1 % 2201)) - 1100;
        if ((w1 >> 128) % 3 == 0) {
            off = ((w1 >> 64) & 1 == 0 ? int24(600) : int24(-600)) + int24(int256((w1 >> 72) % 121)) - 60;
        }
        int24 d = _word(seed, 3) % 2 == 0 ? cap : int24(int256(_word(seed, 2) % uint256(int256(cap) + 1)));
        int24 width = _width(seed);
        if (c.shape == 0) {
            int24 e = _floor(center + off);
            c.ref = e - d;
            (c.lower, c.upper) = (e, e + width);
            c.up = _word(seed, 4) % 5 != 0;
        } else if (c.shape == 1) {
            int24 e = _floor(center + off);
            c.ref = e - 1 + d;
            (c.lower, c.upper) = (e - width, e);
            c.up = _word(seed, 4) % 5 == 0;
        } else {
            c.ref = center + off;
            c.up = _word(seed, 4) % 2 == 0;
            int24 mid = c.shape == 2
                ? c.ref + int24(int256(_word(seed, 5) % uint256(int256(width)))) - width / 2
                : c.ref + int24(int256(_word(seed, 5) % 2401)) - 1200;
            c.lower = _floor(mid - width / 2);
            c.upper = c.lower + width;
        }
        uint160 lo = TickMath.getSqrtPriceAtTick(c.ref);
        uint160 hi = TickMath.getSqrtPriceAtTick(c.ref + 1) - 1;
        uint256 h = _word(seed, 6);
        c.honestSqrt = h % 3 == 0 ? lo : h % 3 == 1 ? hi : lo + uint160((h >> 8) % (uint256(hi - lo) + 1));
    }

    /// @dev The push, from the reference the hook actually reads once the honest price is placed. A
    /// price moved down onto a tick's floor leaves the pool's tick one below it, and the reference
    /// with it; the honest price is then the top of that lower tick, inclusive.
    function _push(Case memory c, uint256 seed) internal view {
        c.extreme = c.up ? TickMath.getSqrtPriceAtTick(c.ref + cap + 1) - 1 : TickMath.getSqrtPriceAtTick(c.ref - cap);
        uint256 p = _word(seed, 7) % 8;
        if (p < 4) {
            c.pushTo = c.extreme;
        } else if (p == 4) {
            c.pushTo = c.up ? c.extreme + 1 : c.extreme - 1;
        } else if (p == 5) {
            c.pushTo = c.up ? c.extreme - 1 : c.extreme + 1;
        } else {
            (uint160 a, uint160 b) = c.up ? (c.honestSqrt, c.extreme) : (c.extreme, c.honestSqrt);
            c.pushTo = b > a ? a + uint160((_word(seed, 9)) % (uint256(b - a) + 1)) : a;
        }
    }

    /// @dev token0's share of value, in bps, that a position in [lower, upper] holds at sqrt price p.
    function _naturalShareBps(uint160 p, int24 lower, int24 upper) internal pure returns (uint256) {
        uint160 pa = TickMath.getSqrtPriceAtTick(lower);
        uint160 pb = TickMath.getSqrtPriceAtTick(upper);
        if (p <= pa) return 10_000;
        if (p >= pb) return 0;
        uint256 a = FullMath.mulDiv(pb - p, p, pb);
        return a * 10_000 / (a + (p - pa));
    }

    function _clampBps(int256 x, int256 lo, int256 hi) internal pure returns (uint256) {
        return uint256(x < lo ? lo : x > hi ? hi : x);
    }

    /// @dev The curator's recentre: sells the token that brings token0's share of vault1's value to
    /// the new range's ratio (at the honest or the pushed price), clamped inside the base-value
    /// bounds, with up to 3% of jitter, or up to 20% on a quarter of the seeds, which varies the
    /// rebalance size away from the ratio fit.
    function _intentFor(Case memory c, uint256 seed) internal view returns (PairClearinghouse.Intent memory a) {
        uint160 aim = _word(seed, 10) % 2 == 0 ? c.honestSqrt : c.pushTo;
        int256 target = int256(_clampBps(int256(_naturalShareBps(aim, c.lower, c.upper)), 1600, 8400));
        uint256 j = _word(seed, 11);
        target += (j >> 128) % 4 == 0 ? int256(j % 4001) - 2000 : int256(j % 601) - 300;
        a = _intentAt(c, _clampBps(target, 1520, 8480));
    }

    /// @dev vault1's intent to hold `share` bps of its value in token0 at the honest price, in c's range.
    function _intentAt(Case memory c, uint256 share) internal view returns (PairClearinghouse.Intent memory a) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 v0 = FullMath.mulDiv(a0, honestPrice, 1e18);
        uint256 want0 = (v0 + a1) * share / 10_000;
        if (want0 > v0) {
            uint256 sell1 = want0 - v0;
            a = intent(true, false, sell1, FullMath.mulDiv(sell1, 1e18, honestPrice) * 995 / 1000);
        } else {
            uint256 sell0 = FullMath.mulDiv(v0 - want0, 1e18, honestPrice);
            a = intent(true, true, sell0, FullMath.mulDiv(sell0, honestPrice, 1e18) * 995 / 1000);
        }
        a.nonce = 7;
        (a.lower, a.upper) = (c.lower, c.upper);
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
    }

    /// @dev vault1's value at the exact honest price, in token1 atoms times 2^64, so that a change
    /// of one atom is not lost to the rounding of a WAD price.
    function _vaultValue() internal view returns (int256) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        return int256(FullMath.mulDiv(a0, uint256(honestSqrt) * honestSqrt, uint256(1) << 128) + (a1 << 64));
    }

    function _logAtoms(string memory label, int256 x64) internal {
        emit log_named_decimal_int(label, x64 * 1e6 / int256(uint256(1) << 64), 6);
    }

    /// @dev Only the settlement may revert; a revert anywhere else fails the test.
    function _execute(PairClearinghouse.Intent memory a, bytes memory sig) internal returns (bool ok, bytes4 reason) {
        (uint256 refPrice,,) = liquidityHook.read();
        uint256 pay = a.sellToken0
            ? FullMath.mulDivRoundingUp(a.sellAmount, refPrice, 1e18)
            : FullMath.mulDivRoundingUp(a.sellAmount, 1e18, refPrice);
        try clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(pay, 0)) {
            ok = true;
        } catch (bytes memory err) {
            if (err.length >= 4) reason = bytes4(err);
        }
    }

    function runCase(uint256 seed) public returns (Res memory r) {
        Case memory c = _case(seed);
        r.shape = c.shape;
        _next(1);
        _moveTo(c.honestSqrt);
        _next(1500);
        (, int24 t,) = liquidityHook.read();
        (, int24 spotTick) = _spot();
        assertEq(t, spotTick, "the reference sits on the honest price's tick");
        assertTrue(t == c.ref || (t == c.ref - 1 && c.honestSqrt == TickMath.getSqrtPriceAtTick(c.ref)));
        c.ref = t;
        _push(c, seed);
        honestPrice = FullMath.mulDiv(c.honestSqrt, uint256(c.honestSqrt) * 1e18, uint256(1) << 192);
        honestSqrt = c.honestSqrt;
        r.tolerance = _oneAtom();
        VennorTypes.Position memory old = vault1.position();
        r.oldInRange = c.honestSqrt >= TickMath.getSqrtPriceAtTick(old.lower)
            && c.honestSqrt < TickMath.getSqrtPriceAtTick(old.upper);
        _next(1);
        PairClearinghouse.Intent memory a = _intentFor(c, seed);
        r.sell0 = a.sellToken0;
        r.wide = (_word(seed, 11) >> 128) % 4 == 0;
        bytes memory sig = sign(a, MANAGER_KEY_1);
        r.leg = _leg(a);
        r.before = _vaultValue();
        uint256 snap = vm.snapshotState();
        (r.controlOk,) = _execute(a, sig);
        r.control = _vaultValue() - r.before;
        vm.revertToState(snap);
        _moveTo(c.pushTo);
        (r.attackOk, r.reason) = _execute(a, sig);
        _moveTo(c.honestSqrt);
        r.change = _vaultValue() - r.before;
        r.pushedUp = c.pushTo > c.honestSqrt;
        r.pushedDown = c.pushTo < c.honestSqrt;
        r.atExtreme = c.pushTo == c.extreme;
        (uint160 lo, uint160 hi) = r.pushedUp ? (c.honestSqrt, c.pushTo) : (c.pushTo, c.honestSqrt);
        uint160 l = TickMath.getSqrtPriceAtTick(c.lower);
        uint160 u = TickMath.getSqrtPriceAtTick(c.upper);
        r.edgeBetween = (lo < l && l < hi) || (lo < u && u < hi);
        r.singleSided = c.honestSqrt <= l || c.honestSqrt >= u;
    }

    /// @dev The settlement leg alone at the honest price: what vault1 is paid at the reference less
    /// what it sells. The reference is the same with and without the push (the push is the block's
    /// first swap, which marks the honest tick), so this is the baseline where the unpushed control
    /// is refused.
    function _leg(PairClearinghouse.Intent memory a) internal view returns (int256) {
        (uint256 refPrice,,) = liquidityHook.read();
        uint256 p2 = uint256(honestSqrt) * honestSqrt;
        if (a.sellToken0) {
            uint256 pay = FullMath.mulDivRoundingUp(a.sellAmount, refPrice, 1e18);
            return int256(pay << 64) - int256(FullMath.mulDiv(a.sellAmount, p2, uint256(1) << 128));
        }
        uint256 pay0 = FullMath.mulDivRoundingUp(a.sellAmount, 1e18, refPrice);
        return int256(FullMath.mulDiv(pay0, p2, uint256(1) << 128)) - int256(a.sellAmount << 64);
    }

    /// @dev The lesser of zero and the unpushed outcome: the control where it settles, else the leg.
    function _baseline(Res memory r) internal pure returns (int256 b) {
        b = r.controlOk ? r.control : r.leg;
        if (b > 0) b = 0;
    }

    /// @dev One atom of token1 and one wei of token0 at the honest price, in the units of _vaultValue.
    function _oneAtom() internal view returns (int256) {
        return int256((uint256(1) << 64) + FullMath.mulDivRoundingUp(1, uint256(honestSqrt) * honestSqrt, uint256(1) << 128));
    }

    /// @dev The property as stated: where the pushed rebalance settles, vault1's change at the honest
    /// price is at least the lesser of zero and the unpushed outcome (the control, or the leg where
    /// the control is refused).
    function _holds(Res memory r) internal pure returns (bool) {
        if (!r.attackOk) return true;
        return r.change >= _baseline(r);
    }

    /// @dev The property less the rounding pinned in test_statedLimit_R3_aOneWeiPushIntoTheNewRange...:
    /// one atom of token1 (and one wei of token0).
    function _check(Res memory r) internal pure returns (bool) {
        if (!r.attackOk) return true;
        return r.change >= _baseline(r) - r.tolerance;
    }

    function testFuzz_pushRebalanceReturnKeepsTheRebalancingVault(uint256 seed) public {
        Res memory r = runCase(seed);
        assertTrue(_check(r), "push, rebalance and return push cost the rebalancing vault more than an atom");
    }

    /// @dev Places the honest price exactly on the floor of tick r (approached from below), then
    /// settles vault1 into [r, r + width] at `spot` and returns spot to the honest price.
    function settleOnTheEdge(int24 r, int24 width, uint160 spot)
        external
        returns (int256 change, int256 before, int256 solver)
    {
        uint160 floorSqrt = TickMath.getSqrtPriceAtTick(r);
        _next(1);
        _moveTo(floorSqrt - 1_000_000);
        _moveTo(floorSqrt);
        _next(1500);
        (, int24 t,) = liquidityHook.read();
        require(t == r, "reference on the floor's tick");
        honestSqrt = floorSqrt;
        honestPrice = FullMath.mulDiv(floorSqrt, uint256(floorSqrt) * 1e18, uint256(1) << 192);
        _next(1);
        Case memory c;
        (c.lower, c.upper, c.honestSqrt) = (r, r + width, floorSqrt);
        PairClearinghouse.Intent memory a = _intentAt(c, 8400);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        before = _vaultValue();
        solver = -_solverValue();
        _moveTo(spot);
        (bool ok, bytes4 reason) = _execute(a, sig);
        require(ok, string(abi.encodePacked(reason)));
        _moveTo(floorSqrt);
        change = _vaultValue() - before;
        solver += _solverValue();
    }

    /// @dev The pusher's (this contract's, which also pays the fill) tokens at the honest price.
    function _solverValue() internal view returns (int256) {
        uint256 a0 = coin0.balanceOf(address(this));
        uint256 a1 = coin1.balanceOf(address(this));
        return int256(FullMath.mulDiv(a0, uint256(honestSqrt) * honestSqrt, uint256(1) << 128) + (a1 << 64));
    }

    /// Found by the fuzz above (seed 13130 at fee 100; seeds 10415 and 10631 in a wider sweep): the
    /// honest price sits exactly on the floor of the reference tick, which is the lower edge of the
    /// new range, so at the honest price the new position is all token0. The solver pushes spot one
    /// wei up into the range, settles, and pushes it back. The install at the pushed spot rounds the
    /// token1 it adds up to one atom; pushing back one wei returns it to the pool rounded down. The
    /// vault ends exactly one token1 atom below the same settlement at the honest price (measured
    /// 1.3e-7 bps of the vault at each fee); the pusher, who also pays the fill, ends two atoms down.
    /// Any fee, any cap: the push stays inside the reference tick. With vault1's old position in
    /// range at the honest price, the old position's removal at the pushed spot can round the other
    /// way and offset it (measured: no cost with the reference at the centre).
    function test_statedLimit_R3_aOneWeiPushIntoTheNewRangeCostsTheVaultOneAtom() public {
        int24 width = 10 * spacing;
        int24 r = center - 660;
        uint160 floorSqrt = TickMath.getSqrtPriceAtTick(r);
        uint256 snap = vm.snapshotState();
        (int256 control, int256 before, int256 solverControl) = this.settleOnTheEdge(r, width, floorSqrt);
        vm.revertToState(snap);
        (int256 change,, int256 solverPushed) = this.settleOnTheEdge(r, width, floorSqrt + 1);
        vm.revertToState(snap);
        int256 atom = int256(uint256(1) << 64);
        emit log_named_uint("fee (pips)", _fee());
        _logAtoms("vault1 value before (token1 atoms)", before);
        _logAtoms("settled at the honest price: vault1 change (token1 atoms)", control);
        _logAtoms("pushed one wei into the range: vault1 change (token1 atoms)", change);
        _logAtoms("the push's cost (token1 atoms)", control - change);
        emit log_named_decimal_int("the push's cost in bps x1e9 of the vault", (control - change) * 1e13 / before, 0);
        _logAtoms("the pusher's change net of the unpushed settlement (token1 atoms)", solverPushed - solverControl);
        assertEq(control - change, atom, "the one-wei push costs the vault exactly one token1 atom");
        assertLt(solverPushed - solverControl, 0, "the pusher gains nothing from it");
    }

    function _tally(Tally memory t, Res memory r) internal pure {
        if (!r.controlOk) {
            ++t.controlRefused;
            if (r.attackOk) {
                ++t.pushOnly;
                if (!_holds(r)) ++t.belowStrict;
                if (r.change < t.leastPushOnly) t.leastPushOnly = r.change;
                if (r.change - r.leg < t.leastPushOnlyNet) t.leastPushOnlyNet = r.change - r.leg;
            }
            return;
        }
        if (!r.attackOk) {
            ++t.refused;
            if (r.reason == StrategyVault.InvalidReference.selector) ++t.refusedReference;
            else if (r.reason == StrategyVault.InventoryLimitExceeded.selector) ++t.refusedInventory;
            else ++t.refusedOther;
            return;
        }
        ++t.accepted;
        if (r.pushedUp) ++t.up;
        else if (r.pushedDown) ++t.down;
        else ++t.noPush;
        if (r.atExtreme) ++t.atExtreme;
        if (r.edgeBetween) ++t.edgeBetween;
        if (r.singleSided) ++t.singleSided;
        if (r.oldInRange) ++t.oldIn;
        else ++t.oldOut;
        if (r.sell0) ++t.sell0;
        else ++t.sell1;
        if (r.wide) ++t.wide;
        if (r.control < 0) ++t.controlNegative;
        if (r.change < r.control) ++t.pushBelowControl;
        int256 gap = r.control > r.leg ? r.control - r.leg : r.leg - r.control;
        if (gap > t.worstLegGap) t.worstLegGap = gap;
        if (!_holds(r)) ++t.belowStrict;
        if (r.change < t.leastChange) (t.leastChange, t.leastChangeBefore) = (r.change, r.before);
        if (r.change - r.control < t.leastNet) t.leastNet = r.change - r.control;
    }

    /// Fixed seeds through the same generator: how many cases settle with the push (accepted), how
    /// many the vault refuses, and the least change. Floors keep each named shape exercised.
    function test_pushRebalanceReturnCoverage() public {
        Tally memory t;
        (t.leastChange, t.leastNet) = (type(int256).max, type(int256).max);
        (t.leastPushOnly, t.leastPushOnlyNet) = (type(int256).max, type(int256).max);
        uint256 failing;
        for (uint256 seed; seed < 240; ++seed) {
            uint256 snap = vm.snapshotState();
            Res memory r = this.runCase(seed);
            vm.revertToState(snap);
            if (!_check(r)) {
                ++failing;
                emit log_named_uint("failing seed", seed);
                _logAtoms("  change (token1 atoms)", r.change);
                _logAtoms("  control (token1 atoms)", r.control);
                _logAtoms("  leg (token1 atoms)", r.leg);
            }
            _tally(t, r);
        }
        emit log_named_uint("fee (pips)", _fee());
        emit log_named_int("cap (ticks)", cap);
        emit log_named_uint("cases", 240);
        emit log_named_uint("accepted (control and pushed rebalance settle)", t.accepted);
        emit log_named_uint("refused (pushed rebalance reverts)", t.refused);
        emit log_named_uint("  of which InvalidReference (push past the cap)", t.refusedReference);
        emit log_named_uint("  of which InventoryLimitExceeded", t.refusedInventory);
        emit log_named_uint("  of which other", t.refusedOther);
        emit log_named_uint("control refused", t.controlRefused);
        emit log_named_uint("  of which the pushed rebalance settles (push-only)", t.pushOnly);
        if (t.pushOnly != 0) {
            _logAtoms("  least push-only vault1 change (token1 atoms)", t.leastPushOnly);
            _logAtoms("  least push-only change net of the leg (token1 atoms)", t.leastPushOnlyNet);
        }
        emit log_named_uint("accepted, pushed up", t.up);
        emit log_named_uint("accepted, pushed down", t.down);
        emit log_named_uint("accepted, no push", t.noPush);
        emit log_named_uint("accepted, at the largest admitted displacement", t.atExtreme);
        emit log_named_uint("accepted, a range edge between the honest and the pushed price", t.edgeBetween);
        emit log_named_uint("accepted, single-sided at the honest price", t.singleSided);
        emit log_named_uint("accepted, old position in range", t.oldIn);
        emit log_named_uint("accepted, old position out of range", t.oldOut);
        emit log_named_uint("accepted, sells token0", t.sell0);
        emit log_named_uint("accepted, sells token1", t.sell1);
        emit log_named_uint("accepted, size off the ratio fit by up to 20%", t.wide);
        emit log_named_uint("accepted with a negative control", t.controlNegative);
        emit log_named_uint("accepted where the push did worse than the control", t.pushBelowControl);
        emit log_named_uint("settled below the lesser of zero and the unpushed outcome", t.belowStrict);
        _logAtoms("largest |control - leg| where both settle (token1 atoms)", t.worstLegGap);
        _logAtoms("least vault1 change (token1 atoms)", t.leastChange);
        _logAtoms("  vault1 value before it (token1 atoms)", t.leastChangeBefore);
        _logAtoms("least change net of the control (token1 atoms)", t.leastNet);
        assertEq(failing, 0, "push, rebalance and return push cost the rebalancing vault more than an atom");
        assertGe(t.accepted, 80, "accepted floor");
        assertGe(t.up, 20);
        assertGe(t.down, 20);
        assertGe(t.atExtreme, 20);
        assertGe(t.singleSided, 10);
        assertGe(t.oldIn, 10);
        assertGe(t.oldOut, 10);
        assertGe(t.sell0, 10);
        assertGe(t.sell1, 10);
        assertGe(t.wide, 10);
        assertGe(t.refusedReference, 5, "one wei past the cap is refused");
        // At a cap of 0 ticks the honest and the pushed price share the reference tick, so no tick
        // boundary lies strictly between them.
        if (cap == 0) assertEq(t.edgeBetween, 0);
        else assertGe(t.edgeBetween, 10);
    }
}

contract Round3CapFuzzFee100Test is CapFuzzBase {
    function _fee() internal pure override returns (uint24) {
        return 100;
    }

    function _spacing() internal pure override returns (int24) {
        return 1;
    }
}

contract Round3CapFuzzFee500Test is CapFuzzBase {
    function _fee() internal pure override returns (uint24) {
        return 500;
    }

    function _spacing() internal pure override returns (int24) {
        return 10;
    }
}

contract Round3CapFuzzFee3000Test is CapFuzzBase {
    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }
}

/// @dev Found by the fuzz above: with no push at all, a rebalance that sells token0 loses against
/// the honest price when that price sits above the floor of its tick. The hook's reference is the
/// price of the reference tick's floor (clamp of spot to the mark, priced at the tick), and
/// executeSingle settles at the reference, so the vault sells token0 up to one tick (1.0001x)
/// below the honest price. Minimal case: fee 3000 pair, vault1 in range, the honest price at the
/// top wei of tick r, vault1 sells token0 and reinstalls its own range, nobody pushes. With the
/// honest price at the tick floor the same rebalance moves vault1 by -1 atom (measured, valued at
/// the WAD price).
contract Round3TickFloorReferenceTest is CapPairFixture {
    uint256 internal honestPrice;

    function _fee() internal pure override returns (uint24) {
        return 3000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function _vaultValue() internal view returns (int256) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        return int256(FullMath.mulDiv(a0, honestPrice, 1e18) + a1);
    }

    /// @dev Places the honest price at `honestSqrt` in tick currentTick, then settles vault1 selling
    /// `sell0` token0 into its own range at the reference, with no push. Returns vault1's change at
    /// the honest price, its value before and the honest value of what it sold.
    function settleUnpushed(uint160 honestSqrt, uint256 sell0)
        external
        returns (int256 change, int256 before, uint256 soldValue)
    {
        _next(1);
        _moveTo(honestSqrt);
        _next(100);
        (uint256 refPrice, int24 t,) = liquidityHook.read();
        require(t == currentTick, "reference on the honest tick");
        honestPrice = FullMath.mulDiv(honestSqrt, uint256(honestSqrt) * 1e18, uint256(1) << 192);
        _next(1);
        PairClearinghouse.Intent memory a =
            intent(true, true, sell0, FullMath.mulDiv(sell0, honestPrice, 1e18) * 995 / 1000);
        (a.lower, a.upper, a.nonce) = (vault1.position().lower, vault1.position().upper, 7);
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
        bytes memory sig = sign(a, MANAGER_KEY_1);
        before = _vaultValue();
        clearing.executeSingle(
            a, sig, PairClearinghouse.SingleFillPlan(FullMath.mulDivRoundingUp(sell0, refPrice, 1e18), 0)
        );
        change = _vaultValue() - before;
        soldValue = FullMath.mulDiv(sell0, honestPrice, 1e18);
    }

    function test_statedLimit_R3_aRebalanceSellingToken0SettlesAtTheTickFloorBelowTheHonestPrice() public {
        uint160 bottom = TickMath.getSqrtPriceAtTick(currentTick);
        uint160 top = TickMath.getSqrtPriceAtTick(currentTick + 1) - 1;
        uint256[2] memory sells = [uint256(1 ether), 4 ether];
        int256[2] memory atTop;
        for (uint256 k; k < 2; ++k) {
            uint256 snap = vm.snapshotState();
            (int256 floorChange,,) = this.settleUnpushed(bottom, sells[k]);
            vm.revertToState(snap);
            (int256 change, int256 before, uint256 soldValue) = this.settleUnpushed(top, sells[k]);
            vm.revertToState(snap);
            atTop[k] = change;
            emit log_named_decimal_uint("token0 sold", sells[k], 18);
            emit log_named_int("  honest price at the bottom wei of the tick: vault1 change (token1 atoms)", floorChange);
            emit log_named_int("  honest price at the top wei of the tick: vault1 change (token1 atoms)", change);
            emit log_named_int("  vault1 value before (token1 atoms)", before);
            emit log_named_int("  change in bps x100 of the vault", change * 1_000_000 / before);
            emit log_named_int("  change in bps x100 of the value sold", change * 1_000_000 / int256(soldValue));
            // at the tick floor the reference is the honest price
            assertGe(floorChange, -2, "at the tick floor at most two atoms");
            assertLt(change, -1, "the vault sells below the honest price");
            assertGe(change, -int256(soldValue / 10_000) - 2, "by at most one tick of what it sold");
        }
        assertApproxEqRel(atTop[1], atTop[0] * 4, 0.01e18, "the loss scales with the amount sold");
    }
}
