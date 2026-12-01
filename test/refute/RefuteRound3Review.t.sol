// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {RefuteBase} from "test/refute/RefuteLifecycle.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {Review3FactoryFixture} from "test/review3/Review3FactoryCap.t.sol";
import {consentAndActivate} from "test/helpers/OpenConsent.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";

/// @dev Round 3 review (16-review-r3-fresh.md), F1. The hook-referenced pair of OpeningFixture
/// (fee 0.30%, cap 29 ticks, each vault 20 token0 + 40,000 token1 at 2,000). vault2 is the victim:
/// its curator consents for the longest window at depositClose and it is activated. One minute
/// later its curator signs a FlowIntent for 4 token0 (or 7,000 token1) at the creation price and
/// sends openFlow, which reverts PoolNotOpen and leaves the signature in a public transaction with
/// its nonce unspent. At the window's last second the market has drifted; vault1's only holder
/// exits (vault1 Closed, so ready) and in the same block a third party latches trading with a
/// 1-wei swap that leaves the price where it was, replays the leaked FlowIntent, and arbitrages to
/// the market.
contract RefuteR3OpeningOrderTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    struct Outcome {
        int256 before;
        int256 change;
        int256 arbProfit;
        uint256 budgetAfter;
        uint256 sold;
    }

    function _victimReady() internal {
        uint256 close = policy.depositClose;
        vm.warp(close);
        _consent(false, close + vault2.MAX_OPEN_CONSENT());
        vm.prank(ARB);
        vault2.activate(1);
    }

    /// @dev vault2's FlowIntent at the creation price, in the direction that the drift makes stale.
    function _creationIntent(int24 drift) internal view returns (PairClearinghouse.Intent memory a) {
        (uint256 p0,,) = liquidityHook.read();
        bool sell0 = drift > 0;
        if (sell0) {
            a = intent(false, true, 4 ether, FullMath.mulDivRoundingUp(4 ether, p0, 1e18));
        } else {
            a = intent(false, false, 7000e6, FullMath.mulDiv(7000e6, 1e18, p0));
        }
        a.minPriceWad = p0 * 999 / 1000;
        a.maxPriceWad = p0 * 1001 / 1000;
        a.deadline = uint64(policy.depositClose + 1 hours);
    }

    function _latch() internal {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function run(int24 drift, bool withOrder) external returns (Outcome memory o) {
        return this.runAt(drift, withOrder, 1 hours - 61, policy.depositClose + vault2.MAX_OPEN_CONSENT());
    }

    /// @dev The FlowIntent is signed at depositClose + 61 with a deadline `life` seconds later; the
    /// opening happens at `openAt`.
    function runAt(int24 drift, bool withOrder, uint64 life, uint256 openAt) external returns (Outcome memory o) {
        _victimReady();
        vm.warp(policy.depositClose + 61);
        PairClearinghouse.Intent memory a = _creationIntent(drift);
        a.deadline = uint64(vm.getBlockTimestamp()) + life;
        bytes memory leaked = signFlow(a, MANAGER_KEY_2);
        // The curator's own attempt to rest the order while the pool is closed.
        vm.expectRevert(VennorHook.PoolNotOpen.selector);
        clearing.openFlow(a, leaked);
        assertFalse(clearing.nonceUsed(address(vault2), a.nonce), "the reverted open leaves the nonce unspent");

        vm.warp(openAt);
        vm.roll(vm.getBlockNumber() + 1);
        int24 marketTick = currentTick + drift;
        uint256 market = _priceAt(marketTick);
        o.before = _valueAt(vault2, market);
        _exitAll(vault1, investor1);
        _latch();
        assertTrue(_isOpen());
        (, int24 spot,,) = core.getSlot0(pool.toId());
        assertEq(spot, currentTick, "the latch did not move the price");
        if (withOrder) {
            vm.prank(ARB);
            clearing.openFlow(a, leaked);
            (,,, uint256 sellStart,,) = vault2.flow();
            o.sold = sellStart;
        }
        o.arbProfit = _arbTo(marketTick);
        if (withOrder) {
            (,,, uint256 sellStart,,) = vault2.flow();
            uint256 unsold = core.allowance(address(vault2), address(liquidityHook), uint160(address(drift > 0 ? coin0 : coin1)));
            o.sold = sellStart - unsold;
        }
        o.change = _valueAt(vault2, market) - o.before;
        o.budgetAfter = vault2.remainingBudgetQuote();
    }

    /// Amendment 4.1. A 1-wei latch opens trading without moving the price and the block's mark is
    /// the creation tick read as fresh, but the leaked FlowIntent was signed before the opening, so
    /// its validAfter is not after openedAt and the replay reverts PoolNotOpen. The opening without
    /// the order is the stated stale-opening loss and nothing more.
    function test_aLeakedFlowIntentReplayedAfterTheLatchRevertsPoolNotOpen() public {
        int24[4] memory drifts = [int24(300), 900, -300, -900];
        for (uint256 i; i < drifts.length; ++i) {
            uint256 snap = vm.snapshotState();
            Outcome memory control = this.run(drifts[i], false);
            vm.revertToState(snap);
            snap = vm.snapshotState();
            (bool ok, bytes memory ret) = address(this).call(abi.encodeCall(this.run, (drifts[i], true)));
            vm.revertToState(snap);
            console2.log("drift", int256(drifts[i]));
            console2.log("  no order: victim change (bps x100)", _bps(control.change, control.before));
            assertFalse(ok, "the replay is refused");
            assertEq(ret, abi.encodeWithSelector(VennorHook.PoolNotOpen.selector), "with PoolNotOpen");
            assertEq(control.budgetAfter, policy.sessionBudgetQuote, "nothing is charged to the budget");
        }
    }

    /// A 30-second deadline: the leaked FlowIntent is dead at the end of the consent window. Inside
    /// those 30 seconds the replay is refused as well (Amendment 4.1), because it was signed
    /// before the opening; the opening alone meets only the drift of those seconds.
    function test_Review3_aDeadlineOfSecondsLimitsTheReplay() public {
        uint256 snap = vm.snapshotState();
        uint256 windowEnd = policy.depositClose + vault2.MAX_OPEN_CONSENT();
        (bool ok, bytes memory ret) = address(this).call(abi.encodeCall(this.runAt, (900, true, 30, windowEnd)));
        vm.revertToState(snap);
        assertFalse(ok);
        assertEq(bytes4(ret), PairClearinghouse.IntentNotLive.selector, "the replay at the window end is dead");
        uint256 inside = policy.depositClose + 61 + 30;
        snap = vm.snapshotState();
        Outcome memory control = this.runAt(30, false, 30, inside);
        vm.revertToState(snap);
        snap = vm.snapshotState();
        (ok, ret) = address(this).call(abi.encodeCall(this.runAt, (30, true, 30, inside)));
        vm.revertToState(snap);
        console2.log("30 ticks inside a 30-second deadline: no order (bps x100)", _bps(control.change, control.before));
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(VennorHook.PoolNotOpen.selector), "the replay inside the deadline is refused");
    }

    /// Control: once the arbitrage has moved spot to the market, the vault's own maxSpotDeviation
    /// check refuses the same replay in any later block, until the mark has crawled to within 29
    /// ticks of spot. The exposure is the opening block, between the latch and the arbitrage.
    function test_Review3_theSameReplayOneBlockLaterIsRefused() public {
        _victimReady();
        vm.warp(policy.depositClose + 61);
        PairClearinghouse.Intent memory a = _creationIntent(900);
        a.deadline = uint64(policy.depositClose + 2 hours);
        bytes memory leaked = signFlow(a, MANAGER_KEY_2);
        vm.warp(policy.depositClose + vault2.MAX_OPEN_CONSENT());
        vm.roll(vm.getBlockNumber() + 1);
        _exitAll(vault1, investor1);
        _latch();
        _arbTo(currentTick + 900);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.roll(vm.getBlockNumber() + 1);
        vm.expectRevert(StrategyVault.InvalidReference.selector);
        clearing.openFlow(a, leaked);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
    }

    /// Stated limit (design, "Stated limits": with the hook as reference the signed band and
    /// minBuyAmount are the only ties to the outside market). While the pool is closed the hook's
    /// reference stays at the creation price and reads as fresh, so a plain Intent signed around
    /// that price executes at it whenever its holder chooses inside its deadline, with no trading
    /// open at all.
    function test_statedLimit_aPlainIntentSignedBeforeTheOpeningSettlesAtTheFrozenPrice() public {
        _victimReady();
        vm.warp(policy.depositClose + 61);
        PairClearinghouse.Intent memory a = _creationIntent(900);
        a.lower = center - 1200;
        a.upper = center + 1200;
        bytes memory sig = sign(a, MANAGER_KEY_2);
        (uint256 p0,,) = liquidityHook.read();
        vm.warp(policy.depositClose + vault2.MAX_OPEN_CONSENT());
        vm.roll(vm.getBlockNumber() + 1);
        assertFalse(_isOpen(), "the pool never opened");
        uint256 market = _priceAt(currentTick + 900);
        int256 before = _valueAt(vault2, market);
        (uint256 p1,, uint64 at) = liquidityHook.read();
        assertEq(p1, p0, "the reference is still the creation price");
        assertEq(at, vm.getBlockTimestamp(), "and reads as fresh");
        uint256 quote = FullMath.mulDivRoundingUp(4 ether, p0, 1e18);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(quote, 0));
        int256 change = _valueAt(vault2, market) - before;
        console2.log("vault2 change at +900 ticks, closed pool (bps x100)", _bps(change, before));
        assertLt(_bps(change, before), -3000, "4 token0 sold at the creation price, 9.4% under the market");
    }
}

/// @dev Returns two words where read() promises three.
contract ShortOracle {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(32, 2)
            return(0, 64)
        }
    }
}

/// @dev Returns three words, the tick word outside int24.
contract WideTickOracle {
    fallback() external {
        assembly {
            mstore(0, 2000000000)
            mstore(32, shl(200, 1))
            mstore(64, timestamp())
            return(0, 96)
        }
    }
}

/// @dev Returns `words` words: price, tick word, and the block time plus `timeOffset`. The values
/// live in the runtime code, so the code can be etched over another oracle's address.
contract WordsOracle {
    uint256 internal immutable price;
    uint256 internal immutable tickWord;
    uint256 internal immutable timeOffset;
    uint256 internal immutable words;

    constructor(uint256 price_, uint256 tickWord_, uint256 timeOffset_, uint256 words_) {
        price = price_;
        tickWord = tickWord_;
        timeOffset = timeOffset_;
        words = words_;
    }

    fallback() external {
        uint256 p = price;
        uint256 t = tickWord;
        uint256 at = timeOffset + block.timestamp;
        uint256 size = words * 32;
        assembly {
            mstore(0, p)
            mstore(32, t)
            mstore(64, at)
            return(0, size)
        }
    }
}

/// @dev F2, external-oracle pair (maxSpotDeviation 600): the swap that opens trading reads each
/// Active vault's openable(), which reads the vault's oracle.
contract RefuteR3MalformedOracleTest is OpeningFixture {
    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }

    function _activateBoth() internal {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
    }

    function _open1Wei() external {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function _etchWords(uint256 price, uint256 tickWord, uint256 timeOffset, uint256 words) internal {
        vm.etch(address(refFeed), address(new WordsOracle(price, tickWord, timeOffset, words)).code);
    }

    /// @dev openable() is false and the swap that would open trading reverts exactly PoolNotOpen.
    function _closed(string memory shape) internal {
        assertFalse(vault1.openable(), shape);
        vm.expectRevert(_notOpen());
        this._open1Wei();
        assertFalse(_isOpen(), shape);
    }

    /// Amendment 3.2: an oracle read that reverts counts as false. Return data that read() cannot
    /// decode counts the same: openable() returns false and the opening swap reverts PoolNotOpen.
    /// The wide words below truncate to a fresh, coherent reading, so a cast without a bound
    /// would open the pool.
    function test_malformedOracleDataMakesOpenableFalse() public {
        _activateBoth();
        address feed = address(refFeed);
        bytes memory saved = feed.code;
        uint256 tickWord = uint256(int256(currentTick));

        // control: the same reading, well formed, is openable
        _etchWords(QUOTE, tickWord, 0, 3);
        assertTrue(vault1.openable(), "a well-formed reading is openable");

        vm.etch(feed, type(ShortOracle).runtimeCode);
        _closed("two words");
        _etchWords(QUOTE, tickWord, 0, 2);
        _closed("a valid reading cut to two words");
        vm.etch(feed, type(WideTickOracle).runtimeCode);
        _closed("tick word outside int24");
        _etchWords(QUOTE, uint256(int256(currentTick) + int256(1 << 24)), 0, 3);
        _closed("tick word that truncates to the current tick");
        _etchWords(QUOTE, tickWord, 1 << 64, 3);
        _closed("time word that truncates to now");
        vm.etch(feed, "");
        _closed("no code");

        // An in-kind exit still works while the oracle returns garbage.
        vm.startPrank(investor1);
        (uint256 a0, uint256 a1) = vault1.exit(vault1.balanceOf(investor1) / 2, investor1, 0, 0);
        vm.stopPrank();
        assertGt(a0, 0);
        assertGt(a1, 0);

        vm.etch(feed, saved);
        this._open1Wei();
        assertTrue(_isOpen());
    }
}

/// @dev F3, external-oracle fixture with trading open (Amendment 3.3).
contract RefuteR3ResumeRevocationTest is RefuteBase {
    function _flowSettledCount(Vm.Log[] memory logs, address vault) internal view returns (uint256 count) {
        (count,,) = FlowLogs.flowSettled(logs, address(clearing), vault);
    }

    /// Stated limit (Amendment 4.3). cancelNonce, the curator's way to revoke a handed-out Intent
    /// signature, is a no-op for the Intent signature that resumes an open flow: its nonce was
    /// spent at openFlow and the resume path does not read it. closeFlow is the revocation. A
    /// plain Intent on another nonce is revoked.
    function test_statedLimit_cancelNonceDoesNotRevokeAResumeSignature() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resume = sign(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        vm.prank(_curator(true));
        clearing.cancelNonce(address(vault1), a.nonce);
        assertTrue(_isOpen(vault1));
        vm.recordLogs();
        clearing.executeSingle(a, resume, _single(1990e6));
        assertEq(_flowSettledCount(vm.getRecordedLogs(), address(vault1)), 1, "settled after the curator cancelled the nonce");
        assertFalse(_isOpen(vault1));

        // control: a plain Intent on a fresh nonce is revoked by the same call
        _next(61);
        PairClearinghouse.Intent memory p = intent(true, true, 1 ether, 1990e6);
        p.nonce = 2;
        bytes memory plain = sign(p, MANAGER_KEY_1);
        vm.prank(_curator(true));
        clearing.cancelNonce(address(vault1), 2);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(p, plain, _single(1990e6));
    }

    /// Stated limit (Amendment 4.4). The first flow buying token1 seeds vault1's token1 claim with
    /// one atom. The settlement counts and sweeps exactly what the order bought and leaves the
    /// atom; the last exit empties the wallet and leaves the atom as a claim of the closed vault.
    function test_statedLimit_theSeededAtomStaysWithTheVault() public {
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0 + c1, 0, "no claims before the flow");
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        (, c1) = _claims(vault1);
        assertEq(c1, 1, "openFlow seeds one token1 claim");
        (uint256 o0, uint256 o1) = vault1.totalAssets();
        assertApproxEqAbs(o0, t0, 2, "token0 unchanged by the open");
        assertApproxEqAbs(o1 + 1, t1, 2, "token1 within rounding of before less the seed");

        vm.recordLogs();
        _swap(false, -500e6);
        (, uint256 filledBought) = FlowLogs.orderFills(vm.getRecordedLogs(), address(liquidityHook), address(vault1));
        assertGt(filledBought, 0);
        (, c1) = _claims(vault1);
        assertEq(c1, filledBought + 1, "the fills sit above the seed");

        vm.recordLogs();
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), _single(1990e6));
        (uint256 n,, uint256 flowBuy) = FlowLogs.flowSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(n, 1);
        assertEq(flowBuy, filledBought, "the settlement counts the fills, not the seed");
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "the atom stays after settle");

        (uint256 s0, uint256 s1) = vault1.totalAssets();
        vm.startPrank(investor1);
        (uint256 a0, uint256 a1) = vault1.exit(vault1.balanceOf(investor1), investor1, 0, 0);
        vm.stopPrank();
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        assertApproxEqAbs(a0, s0, 2, "the last exit pays token0 in full");
        assertApproxEqAbs(a1, s1, 2, "and token1, within rounding");
        assertEq(coin0.balanceOf(address(vault1)), 0, "no token0 left in the wallet");
        assertEq(coin1.balanceOf(address(vault1)), 0, "no token1 left in the wallet");
        (c0, c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "the atom stays after the last exit, as a claim of the closed vault");
    }
}

/// @dev F4 (Amendment 4.2), hook-referenced pair. Both vaults Active, both mandates expired.
contract RefuteR3ExpiryTest is OpeningFixture {
    function _latch() external {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function _expireBothActive() internal {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(uint256(policy.expiry) + 1);
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// Amendment 4.2. Past both mandates' expiry approveOpen reverts MandateExpired, neither
    /// expired Active vault is openable, and the latch reverts PoolNotOpen.
    function test_expiredActiveVaultsCannotConsentAndThePoolStaysClosed() public {
        _expireBothActive();
        assertFalse(vault1.openable(), "consent lapsed");
        vm.expectRevert(_notOpen());
        this._latch();

        for (uint256 k; k < 2; ++k) {
            vm.prank(curatorAddress(k == 0));
            vm.expectRevert(StrategyVault.MandateExpired.selector);
            _vault(k == 0).approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        }
        assertFalse(vault1.openable(), "expired vault1 is not openable");
        assertFalse(vault2.openable(), "expired vault2 is not openable");
        vm.expectRevert(_notOpen());
        this._latch();
        assertFalse(_isOpen(), "the pool stays closed");

        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        clearing.openFlow(a, sig);
    }

    /// Amendment 4.2 and the closed-pool limit: an expired Active vault keeps the pool closed until
    /// its last share exits, and every holder exits in kind throughout, for its pro rata share of
    /// both tokens.
    function test_anExpiredActiveVaultKeepsThePoolClosedAndEveryHolderExitsInKind() public {
        // both curators consent half an hour before the expiry, live until half an hour after it
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(uint256(policy.expiry) - 30 minutes);
        _consent(true, uint256(policy.expiry) + 30 minutes);
        _consent(false, uint256(policy.expiry) + 30 minutes);
        vm.warp(uint256(policy.expiry) + 1);
        vm.roll(vm.getBlockNumber() + 1);
        // vault2 has a second holder
        uint256 third = vault2.balanceOf(investor2) / 3;
        vm.prank(investor2);
        vault2.transfer(investor1, third);
        StrategyVault[2] memory vs = [vault1, vault2];
        address[3] memory holders = [investor1, investor2, investor1];
        uint256[3] memory which = [uint256(0), 1, 1];
        for (uint256 k; k < 3; ++k) {
            StrategyVault v = vs[which[k]];
            address h = holders[k];
            uint256 shares = v.balanceOf(h);
            uint256 supply = v.totalSupply();
            (uint256 t0, uint256 t1) = v.totalAssets();
            vm.expectRevert(_notOpen());
            this._latch();
            uint256 b0 = coin0.balanceOf(h);
            uint256 b1 = coin1.balanceOf(h);
            (uint256 a0, uint256 a1) = _exitAll(v, h);
            assertGt(a0, 0, "token0 paid in kind");
            assertGt(a1, 0, "token1 paid in kind");
            assertEq(coin0.balanceOf(h) - b0, a0);
            assertEq(coin1.balanceOf(h) - b1, a1);
            assertApproxEqRel(a0, t0 * shares / supply, 1e6, "pro rata token0");
            assertApproxEqRel(a1, t1 * shares / supply, 1e6, "pro rata token1");
        }
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        assertEq(uint8(vault2.phase()), uint8(VennorTypes.Phase.Closed));
    }
}

/// @dev F5: the factory's displacement cap through the real factory.
contract RefuteR3FactoryNegativeDeviationTest is Review3FactoryFixture {
    /// The vault constructor refuses a negative maxSpotDeviation on either kind of pair, so the
    /// factory refuses it too: predictPair and createPair both revert InvalidConfiguration, for
    /// either vault, on a hook-referenced and on an external-oracle pair.
    function test_aNegativeDeviationIsRefusedByPredictAndCreate() public {
        int24[2] memory devs = [int24(-1), type(int24).min];
        for (uint256 k; k < 2; ++k) {
            _set(3000, devs[k], 0);
            _rejected();
            _set(3000, 0, devs[k]);
            _rejected();
        }
        cfg.oracle = oracle;
        _set(3000, -1, 600);
        _rejected();
        _set(3000, 600, -1);
        _rejected();
        // controls: zero on the hook-referenced pair, and 600 on the external pair, are created
        uint256 snap = vm.snapshotState();
        _set(3000, 600, 600);
        _accepted();
        vm.revertToState(snap);
        cfg.oracle = IReferenceOracle(address(0));
        _set(3000, 0, 0);
        _accepted();
    }
}
