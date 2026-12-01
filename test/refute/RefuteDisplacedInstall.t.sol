// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowHookBase} from "test/FlowHook.t.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev A solver who holds a curator's signed rebalance moves spot inside the vault's
/// maxSpotDeviation, settles the rebalance itself (the vault installs its new range at the
/// moved spot), and moves spot back, all in one transaction. Everything is valued at the
/// honest price the block opened at.
abstract contract DisplacedInstallBase is FlowHookBase {
    struct Outcome {
        int256 attacker;
        int256 vault1;
        int256 vault2;
        int256 vault1AtTruePrice;
        int24 pushedTick;
    }

    struct Row {
        uint256 accepted;
        uint256 negative;
        uint256 belowOneAtom;
        int256 minChange;
    }

    uint256 internal honestPrice;
    uint160 internal honestSqrt;
    int24 internal honestTick;
    uint256 internal constant SELL = 0.1 ether;

    function _markHonest() internal {
        (honestSqrt, honestTick) = _spot();
        (honestPrice,,) = liquidityHook.read();
    }

    function _value(uint256 a0, uint256 a1) internal view returns (int256) {
        return int256(FullMath.mulDiv(a0, honestPrice, 1e18) + a1);
    }

    function _vaultValue(StrategyVault v) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return _value(a0, a1);
    }

    function _mine() internal view returns (int256) {
        return _value(coin0.balanceOf(address(this)), coin1.balanceOf(address(this)));
    }

    function _moveTo(uint160 target) internal {
        (uint160 s,) = _spot();
        if (s == target) return;
        bool down = target < s;
        router.swap(
            pool,
            SwapParams(down, down ? -int256(1000 ether) : -int256(1_000_000e6), target),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    /// @dev The curator recentres vault1 into a narrower range and sells a small token0 leg
    /// with a 1% band and a 0.5% signed floor. The leg is small so the solver's own price is
    /// not the source of any gain: the solver pays the reference value, rounded up.
    function _rebalance(int24 halfWidth) internal view virtual returns (PairClearinghouse.Intent memory a) {
        a = intent(true, true, SELL, FullMath.mulDiv(SELL, honestPrice * 995 / 1000, 1e18));
        _recentre(a, halfWidth);
    }

    function _recentre(PairClearinghouse.Intent memory a, int24 halfWidth) internal view {
        int24 mid = honestTick / 60 * 60;
        a.lower = mid - halfWidth;
        a.upper = mid + halfWidth;
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
    }

    function sandwich(int24 pushTicks, int24 halfWidth) external returns (Outcome memory o) {
        return _sandwich(pushTicks == 0 ? 0 : TickMath.getSqrtPriceAtTick(honestTick + pushTicks), halfWidth);
    }

    /// @dev The same sandwich with the push sent to an exact sqrt price (0: no push).
    function sandwichTo(uint160 target, int24 halfWidth) external returns (Outcome memory o) {
        return _sandwich(target, halfWidth);
    }

    function _sandwich(uint160 target, int24 halfWidth) internal returns (Outcome memory o) {
        uint256 truePrice = _priceWad(honestSqrt);
        int256 me = _mine();
        int256 v1 = _vaultValue(vault1);
        int256 v1True = _vaultValueAt(vault1, truePrice);
        int256 v2 = _vaultValue(vault2);
        if (target != 0) _moveTo(target);
        (, o.pushedTick) = _spot();
        PairClearinghouse.Intent memory a = _rebalance(halfWidth);
        (uint256 ref,,) = liquidityHook.read();
        uint256 pay = a.sellToken0
            ? FullMath.mulDivRoundingUp(a.sellAmount, ref, 1e18)
            : FullMath.mulDivRoundingUp(a.sellAmount, 1e18, ref);
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(pay, 0));
        _moveTo(honestSqrt);
        o.attacker = _mine() - me;
        o.vault1 = _vaultValue(vault1) - v1;
        o.vault2 = _vaultValue(vault2) - v2;
        o.vault1AtTruePrice = _vaultValueAt(vault1, truePrice) - v1True;
    }

    /// @dev vault1's value at a given price rather than at the reference (the bottom of the
    /// reference tick).
    function _vaultValueAt(StrategyVault v, uint256 price) internal view returns (int256) {
        (uint256 a0, uint256 a1) = v.totalAssets();
        return int256(FullMath.mulDiv(a0, price, 1e18) + a1);
    }

    /// @dev Moves the honest price to an exact sqrt price inside the honest tick and lets a new
    /// block open there, so the reference reads that tick. A price reached going down that lands
    /// on an initialized or word-boundary tick reads one tick lower; one sqrt unit up avoids it.
    function _placeHonest(uint160 target) internal {
        int24 tick = TickMath.getTickAtSqrtPrice(target);
        _moveTo(target);
        (, int24 spot) = _spot();
        if (spot != tick) _moveTo(target + 1);
        _next(12);
        _markHonest();
        (, int24 ref,) = liquidityHook.read();
        assertEq(honestTick, tick, "the honest price stays in its tick");
        assertEq(ref, tick, "the reference reads the honest tick");
    }

    /// @dev The largest displacement from the honest price the vault's whole-tick check admits:
    /// up, one sqrt unit below the boundary of tick (reference + cap + 1); down, the lowest price
    /// that still reads as tick (reference - cap).
    function _admittedExtreme(bool up) internal returns (uint160 target) {
        int24 cap = _spotDeviation();
        if (up) return TickMath.getSqrtPriceAtTick(honestTick + cap + 1) - 1;
        target = TickMath.getSqrtPriceAtTick(honestTick - cap);
        uint256 snap = vm.snapshotState();
        _moveTo(target);
        (, int24 spot) = _spot();
        vm.revertToState(snap);
        if (spot != honestTick - cap) ++target;
    }

    struct SubTickRow {
        uint256 accepted;
        uint256 upAccepted;
        uint256 downAccepted;
        uint256 belowOneAtom;
        uint256 refusedOnInventory;
        uint256 upRefusedOnInventory;
        uint256 refusedOtherwise;
        int256 minChange;
        int256 minChangeAtTruePrice;
    }

    /// @dev For one half-width: the honest price as set up, at the bottom of its tick and at the
    /// top of its tick, each pushed to the admitted extreme on both sides. Logs vault1's change
    /// at the reference price and at the true pre-push price, or the refusal.
    function _subTickRow(int24 halfWidth) internal returns (SubTickRow memory r) {
        r.minChange = type(int256).max;
        r.minChangeAtTruePrice = type(int256).max;
        string[3] memory placements = ["as set up", "bottom of its tick", "top of its tick"];
        int24 cap = _spotDeviation();
        for (uint256 p; p < 3; ++p) {
            for (uint256 side; side < 2; ++side) {
                bool up = side == 0;
                uint256 snap = vm.snapshotState();
                if (p == 1) _placeHonest(TickMath.getSqrtPriceAtTick(honestTick));
                if (p == 2) _placeHonest(TickMath.getSqrtPriceAtTick(honestTick + 1) - 1);
                uint160 target = _admittedExtreme(up);
                string memory at = string.concat(
                    "  half-width ", vm.toString(halfWidth), ", honest ", placements[p], up ? ", up to " : ", down to ",
                    vm.toString(up ? cap : -cap), " ticks and the sub-tick rest"
                );
                try this.sandwichTo(target, halfWidth) returns (Outcome memory o) {
                    assertEq(o.pushedTick, up ? honestTick + cap : honestTick - cap, "the push reads reference +- cap");
                    ++r.accepted;
                    if (up) ++r.upAccepted;
                    else ++r.downAccepted;
                    if (o.vault1 < 1 || o.vault1AtTruePrice < 1) ++r.belowOneAtom;
                    if (o.vault1 < r.minChange) r.minChange = o.vault1;
                    if (o.vault1AtTruePrice < r.minChangeAtTruePrice) r.minChangeAtTruePrice = o.vault1AtTruePrice;
                    emit log_named_decimal_int(string.concat(at, ": vault1 change (token1)"), o.vault1, 6);
                    emit log_named_decimal_int(
                        string.concat(at, ": vault1 change at the true pre-push price (token1)"),
                        o.vault1AtTruePrice,
                        6
                    );
                } catch (bytes memory err) {
                    if (bytes4(err) == StrategyVault.InventoryLimitExceeded.selector) {
                        ++r.refusedOnInventory;
                        if (up) ++r.upRefusedOnInventory;
                    } else {
                        ++r.refusedOtherwise;
                    }
                    emit log_named_bytes(string.concat(at, ": refused"), err);
                }
                vm.revertToState(snap);
            }
        }
    }

    /// @dev True when the whole-tick push is accepted.
    function _accepts(int24 push, int24 halfWidth) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        try this.sandwich(push, halfWidth) {
            ok = true;
        } catch {}
        vm.revertToState(snap);
    }

    /// @dev Amendment 2.5 at the cap with sub-tick extremes. For every half-width:
    /// - every accepted extreme leaves vault1 at least one atom better off, at the reference
    ///   price and at the true pre-push price;
    /// - the cap admits every extreme: a refusal is the inventory check's, never the reference's;
    /// - on each side where the whole-tick push to the cap is accepted, an extreme is too, except
    ///   upward at the half-widths in `upInventoryOnly`, where the inventory check refuses the three
    ///   upward extremes (their true push is just under cap + 1 ticks);
    /// - wherever any whole-tick push is accepted an extreme is too, except at the half-widths in
    ///   `inventoryOnly`, where the inventory check refuses all six.
    function _subTickGrid(int24[] memory halfWidths, int24[] memory inventoryOnly, int24[] memory upInventoryOnly)
        internal
    {
        uint256 belowOneAtom;
        int24 cap = _spotDeviation();
        for (uint256 i; i < halfWidths.length; ++i) {
            int24 w = halfWidths[i];
            Row memory whole = _row(w, cap);
            SubTickRow memory r = _subTickRow(w);
            string memory h = vm.toString(w);
            emit log_named_uint(string.concat("half-width ", h, ": sub-tick extremes accepted of 6"), r.accepted);
            if (r.accepted != 0) {
                emit log_named_decimal_int(
                    string.concat("half-width ", h, ": least sub-tick change (token1)"), r.minChange, 6
                );
                emit log_named_decimal_int(
                    string.concat("half-width ", h, ": least sub-tick change at the true price (token1)"),
                    r.minChangeAtTruePrice,
                    6
                );
            }
            assertEq(r.refusedOtherwise, 0, "the cap admits every extreme");
            bool upListed;
            for (uint256 j; j < upInventoryOnly.length; ++j) {
                if (upInventoryOnly[j] == w) upListed = true;
            }
            if (upListed) assertEq(r.upRefusedOnInventory, 3, "up listed: the inventory check refuses the three");
            else if (_accepts(cap, w)) assertGt(r.upAccepted, 0, "up: an extreme is accepted where +cap is");
            if (_accepts(-cap, w)) assertGt(r.downAccepted, 0, "down: an extreme is accepted where -cap is");
            bool listed;
            for (uint256 j; j < inventoryOnly.length; ++j) {
                if (inventoryOnly[j] == w) listed = true;
            }
            if (listed) {
                assertGt(whole.accepted, 0, "listed: a whole-tick push is accepted");
                assertEq(r.refusedOnInventory, 6, "listed: the inventory check refuses all six extremes");
            } else if (whole.accepted != 0) {
                assertGt(r.accepted, 0, "an extreme is accepted wherever a whole-tick push is");
            }
            belowOneAtom += r.belowOneAtom;
        }
        emit log_named_uint("accepted sub-tick extremes leaving vault1 below +1 atom", belowOneAtom);
        assertEq(belowOneAtom, 0, "every accepted extreme leaves vault1 at least one atom better off");
    }

    /// @dev Sandwiches the recentre to halfWidth at every push from -maxPush to +maxPush in steps
    /// of 10 ticks, logging vault1's change for each accepted push and the reason for each refusal.
    function _row(int24 halfWidth, int24 maxPush) internal returns (Row memory r) {
        r.minChange = type(int256).max;
        string memory h = vm.toString(halfWidth);
        for (int24 push = -maxPush; push <= maxPush; push += 10) {
            if (push == 0) continue;
            string memory at = string.concat("  half-width ", h, ", push ", vm.toString(push));
            uint256 snap = vm.snapshotState();
            try this.sandwich(push, halfWidth) returns (Outcome memory o) {
                ++r.accepted;
                if (o.vault1 < 0) ++r.negative;
                if (o.vault1 < 1) ++r.belowOneAtom;
                if (o.vault1 < r.minChange) r.minChange = o.vault1;
                emit log_named_decimal_int(string.concat(at, ": vault1 change (token1)"), o.vault1, 6);
            } catch (bytes memory err) {
                emit log_named_bytes(string.concat(at, ": refused"), err);
            }
            vm.revertToState(snap);
        }
        emit log_named_uint(string.concat("half-width ", h, ": pushes accepted"), r.accepted);
        if (r.accepted != 0) {
            emit log_named_decimal_int(string.concat("half-width ", h, ": least vault1 change (token1)"), r.minChange, 6);
        }
    }

    /// @dev The grid's assertions: every accepted push leaves vault1 no worse off, and each
    /// half-width accepts at least one push.
    function _grid(int24[] memory halfWidths, int24 maxPush) internal returns (uint256 belowOneAtom) {
        for (uint256 i; i < halfWidths.length; ++i) {
            Row memory r = _row(halfWidths[i], maxPush);
            assertEq(r.negative, 0, "an accepted push never costs the rebalancing vault");
            assertGt(r.accepted, 0, "each half-width accepts at least one push");
            belowOneAtom += r.belowOneAtom;
        }
        emit log_named_uint("accepted pushes leaving vault1 below +1 atom", belowOneAtom);
    }

    function _allHalfWidths() internal pure returns (int24[] memory w) {
        w = new int24[](9);
        (w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7], w[8]) = (60, 120, 180, 240, 300, 600, 900, 1200, 1800);
    }
}

/// @dev Econ F2 as measured before round 2, with a 600-tick allowance.
contract RefuteDisplacedInstallTest is DisplacedInstallBase {
    struct Best {
        int24 push;
        Outcome outcome;
        uint256 accepted;
    }

    /// @dev The figures of econ F2 were measured with a 600-tick allowance, which the factory
    /// now refuses on a hook-referenced pair; this fixture is built without the factory.
    function _spotDeviation() internal pure override returns (int24) {
        return 600;
    }

    function setUp() public override {
        super.setUp();
        _activateBoth();
        _swapExact(true, -0.001 ether);
        _next(12);
        _markHonest();
    }

    /// @dev The relayer of a FlowIntent opens the flow at a moved spot and moves spot back.
    function flowSandwich(int24 pushTicks, bool sell0, uint256 amount) external returns (Outcome memory o) {
        int256 me = _mine();
        int256 v1 = _vaultValue(vault1);
        int256 v2 = _vaultValue(vault2);
        if (pushTicks != 0) _moveTo(TickMath.getSqrtPriceAtTick(honestTick + pushTicks));
        PairClearinghouse.Intent memory a = intent(true, sell0, amount, 1);
        a.minPriceWad = honestPrice * 99 / 100;
        a.maxPriceWad = honestPrice * 101 / 100;
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        _moveTo(honestSqrt);
        o.attacker = _mine() - me;
        o.vault1 = _vaultValue(vault1) - v1;
        o.vault2 = _vaultValue(vault2) - v2;
    }

    function _sweep(int24 halfWidth) internal returns (Best memory b) {
        b.outcome.attacker = type(int256).min;
        for (int24 push = -600; push <= 600; push += 30) {
            if (push == 0) continue;
            uint256 snap = vm.snapshotState();
            try this.sandwich(push, halfWidth) returns (Outcome memory o) {
                ++b.accepted;
                if (o.attacker > b.outcome.attacker) (b.push, b.outcome) = (push, o);
            } catch {}
            vm.revertToState(snap);
        }
    }

    function _bps(int256 change, int256 base) internal pure returns (int256) {
        return change * 1_000_000 / base;
    }

    function _report(string memory title, Best memory b, int256 base) internal {
        emit log_string(title);
        emit log_named_int("  best push (ticks)", b.push);
        emit log_named_uint("  pushes accepted of 40", b.accepted);
        emit log_named_decimal_int("  attacker profit (token1, honest price)", b.outcome.attacker, 6);
        emit log_named_decimal_int("  vault1 change (token1)", b.outcome.vault1, 6);
        emit log_named_decimal_int("  vault1 change, bps of vault1", _bps(b.outcome.vault1, base), 2);
        emit log_named_decimal_int("  vault2 change (token1)", b.outcome.vault2, 6);
    }

    /// Control: the same rebalance settled without the sandwich leaves both vaults whole.
    function test_controlRebalanceWithoutPushIsNeutral() public {
        Outcome memory o = this.sandwich(0, 600);
        emit log_named_decimal_int("control vault1 change (token1)", o.vault1, 6);
        emit log_named_decimal_int("control attacker change (token1)", o.attacker, 6);
        assertGe(o.vault1, -int256(10), "within rounding");
        assertLe(o.attacker, int256(10));
    }

    /// Econ F2: what a 600-tick allowance costs, on a fixture built without the factory (which
    /// now refuses it on a hook-referenced pair). The sandwich is profitable and the vault pays
    /// for it; the session's own loss check does not see it because it closes before the price
    /// is moved back.
    function test_EconF2_sixHundredTickAllowanceOnAFixtureBuiltWithoutTheFactoryLetsTheSolverSandwich()
        public
    {
        int256 base = _vaultValue(vault1);
        uint256 budget = vault1.remainingBudgetQuote();
        Best memory wide = _sweep(900);
        _report("SANDWICH recentre to +-900 ticks", wide, base);
        Best memory mid = _sweep(600);
        _report("SANDWICH recentre to +-600 ticks", mid, base);
        Best memory narrow = _sweep(300);
        _report("SANDWICH recentre to +-300 ticks", narrow, base);
        assertGt(mid.outcome.attacker, 0, "the attacker profits");
        assertLt(mid.outcome.vault1, -int256(100e6), "vault1 loses more than 100 token1");
        // replay the best case to read the budget the session charged
        this.sandwich(mid.push, 600);
        emit log_named_decimal_uint("  budget charged by the session (token1)", budget - vault1.remainingBudgetQuote(), 6);
        assertLe(budget - vault1.remainingBudgetQuote(), 10, "the loss budget charged nothing");
    }

    /// The flow route's own re-add: the relayer of a FlowIntent cannot profit from moving spot
    /// around openFlow, because the re-add never raises liquidity.
    function test_heldOpenFlowReAddSandwichLoses() public {
        int256 bestAttacker = type(int256).min;
        int24 bestPush;
        uint256 accepted;
        for (uint256 side; side < 2; ++side) {
            bool sell0 = side == 0;
            uint256 amount = sell0 ? 3 ether : 6000e6;
            for (int24 push = -600; push <= 600; push += 60) {
                if (push == 0) continue;
                uint256 snap = vm.snapshotState();
                try this.flowSandwich(push, sell0, amount) returns (Outcome memory o) {
                    ++accepted;
                    if (o.attacker > bestAttacker) (bestAttacker, bestPush) = (o.attacker, push);
                } catch {}
                vm.revertToState(snap);
            }
        }
        emit log_named_uint("openFlow sandwiches accepted of 40", accepted);
        emit log_named_int("best push (ticks)", bestPush);
        emit log_named_decimal_int("best attacker result (token1)", bestAttacker, 6);
        assertGt(accepted, 0);
        assertLt(bestAttacker, 0, "every openFlow sandwich loses money");
    }
}

/// @dev Amendment 2.5's grid at the factory's cap, with vault1 in range before the recentre.
contract DisplacementGridTest is DisplacedInstallBase {
    function setUp() public override {
        super.setUp();
        _activateBoth();
        _swapExact(true, -0.001 ether);
        _next(12);
        _markHonest();
    }

    function test_displacementGridAtTheCapNeverCostsTheRebalancingVault() public {
        assertEq(vault1.mandate().maxSpotDeviation, _spotDeviation());
        _grid(_allHalfWidths(), 60);
    }

    /// @dev The whole-tick check admits a true displacement of just under cap + 1 ticks.
    function test_displacementGridSubTickExtremesNeverCostTheRebalancingVault() public {
        assertEq(vault1.mandate().maxSpotDeviation, 29);
        emit log_named_uint("honest sqrt price", honestSqrt);
        emit log_named_uint("bottom of the honest tick", TickMath.getSqrtPriceAtTick(honestTick));
        emit log_named_uint("top of the honest tick", TickMath.getSqrtPriceAtTick(honestTick + 1) - 1);
        _subTickGrid(_allHalfWidths(), new int24[](0), new int24[](0));
    }
}

/// @dev The grid's row where vault1's old position is entirely out of range: the honest price
/// is moved past vault1's upper tick, inside vault2's range, and the mark catches up. vault1
/// holds token1 only, so its recentre sells half its value in token1 for token0.
contract DisplacementGridOutOfRangeTest is DisplacedInstallBase {
    uint256 internal sellOne;

    function setUp() public override {
        super.setUp();
        _shiftRanges();
        _next(1);
        _push(center + 1200);
        _next(1300);
        _markHonest();
        VennorTypes.Position memory p1 = vault1.position();
        VennorTypes.Position memory p2 = vault2.position();
        require(honestTick >= p1.upper, "vault1 out of range");
        require(honestTick > p2.lower && honestTick < p2.upper, "vault2 in range");
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        uint256 v = FullMath.mulDiv(a0, honestPrice, 1e18) + a1;
        sellOne = v / 2 - FullMath.mulDiv(a0, honestPrice, 1e18);
    }

    function _rebalance(int24 halfWidth) internal view override returns (PairClearinghouse.Intent memory a) {
        a = intent(true, false, sellOne, FullMath.mulDiv(sellOne, 1e18, honestPrice) * 995 / 1000);
        a.nonce = 2;
        _recentre(a, halfWidth);
    }

    function test_displacementGridAtTheCapWithVault1OutOfRange() public {
        (uint256 a0,) = vault1.totalAssets();
        emit log_named_decimal_uint("vault1 token0 before the recentre", a0, 18);
        emit log_named_decimal_uint("vault1 sells token1", sellOne, 6);
        _grid(_allHalfWidths(), 60);
    }

    /// @dev The whole-tick check admits a true displacement of just under cap + 1 ticks.
    function test_displacementGridSubTickExtremesWithVault1OutOfRange() public {
        assertEq(vault1.mandate().maxSpotDeviation, 29);
        emit log_named_uint("honest sqrt price", honestSqrt);
        emit log_named_uint("bottom of the honest tick", TickMath.getSqrtPriceAtTick(honestTick));
        emit log_named_uint("top of the honest tick", TickMath.getSqrtPriceAtTick(honestTick + 1) - 1);
        // Measured at cap 29: at half-width 60 the inventory check (InventoryLimitExceeded) refuses
        // all six extremes, as it refuses the whole-tick pushes -29, -19 and +21. At half-width 120
        // it accepts the whole-tick push +29 and refuses the three upward extremes (just under +30).
        int24[] memory inventoryOnly = new int24[](1);
        inventoryOnly[0] = 60;
        int24[] memory upInventoryOnly = new int24[](1);
        upInventoryOnly[0] = 120;
        _subTickGrid(_allHalfWidths(), inventoryOnly, upInventoryOnly);
    }
}
