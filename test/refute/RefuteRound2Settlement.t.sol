// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {RefuteBase} from "test/refute/RefuteLifecycle.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {FlowHookBase} from "test/FlowHook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {PairClearinghouse962} from "test/refute/PairClearinghouse962.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {CrossingMath} from "src/CrossingMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";

/// @dev Round 2 refute, settlement amounts after the solver-payment scaling (spec 2.4). Copied
/// from the refuter's worktree (r2-settlement, test/refute2/RefuteR2Settlement.t.sol). The 962e602
/// clearinghouse it etches for comparison is test/refute/PairClearinghouse962.sol.

/// @dev Round 2, settlement lens: what execute and executeSingle pay after the solver-payment
/// scaling (Amendment 2.4), on the external-oracle fixture (reference fixed at QUOTE).
contract RefuteR2SettlementTest is RefuteBase {
    PairClearinghouse962 internal old962;
    address internal searcher = address(0x5EA4);

    function setUp() public override {
        super.setUp();
        old962 = new PairClearinghouse962(core, address(this));
    }

    // ------------------------------------------------------------------ helpers

    struct Settled {
        uint256 nonce;
        uint256 sold;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
        uint256 fee;
        uint256 charged;
        uint256 before0;
        uint256 before1;
        uint256 after0;
        uint256 after1;
        uint128 liquidity;
    }

    function _settled(Vm.Log[] memory logs, address vault) internal view returns (Settled memory s) {
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (
                e.emitter != address(clearing) || e.topics[0] != PairClearinghouse.VaultSettled.selector
                    || e.topics[2] != bytes32(uint256(uint160(vault)))
            ) continue;
            found = true;
            s = abi.decode(e.data, (Settled));
        }
        assertTrue(found, "VaultSettled");
    }

    function _flowLoss(Vm.Log[] memory logs, address vault) internal pure returns (uint256 loss) {
        (,,, loss) = FlowLogs.flowClosed(logs, vault);
    }

    /// @dev Everything a settlement call leaves behind: success, return or revert data, every log
    /// in order, and the solver's and both vaults' state.
    struct Trace {
        bool ok;
        bytes ret;
        bytes32 logs;
        bytes32 state;
        bytes leg1;
        bytes leg2;
        uint256 gas;
    }

    function _trace(bytes memory data) internal returns (Trace memory t) {
        vm.recordLogs();
        uint256 g = gasleft();
        (t.ok, t.ret) = address(clearing).call(data);
        t.gas = g - gasleft();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 acc;
        for (uint256 i; i < logs.length; ++i) {
            acc = keccak256(abi.encode(acc, logs[i].emitter, logs[i].topics, logs[i].data));
            if (logs[i].emitter == address(clearing) && logs[i].topics[0] == PairClearinghouse.VaultSettled.selector) {
                if (logs[i].topics[2] == bytes32(uint256(uint160(address(vault1))))) t.leg1 = logs[i].data;
                else t.leg2 = logs[i].data;
            }
        }
        t.logs = acc;
        t.state = keccak256(
            abi.encode(
                coin0.balanceOf(address(this)),
                coin1.balanceOf(address(this)),
                snapshot(vault1, investor1, 1),
                snapshot(vault2, investor2, 1)
            )
        );
    }

    /// @dev Runs the same call against the round 2 clearinghouse and, from the same state, against
    /// the 962e602 clearinghouse etched at the same address (same storage layout, same domain).
    function _both(bytes memory data) internal returns (Trace memory now_, Trace memory then_) {
        bytes32 codeNow = keccak256(address(clearing).code);
        uint256 snap = vm.snapshotState();
        now_ = _trace(data);
        vm.revertToState(snap);
        vm.etch(address(clearing), address(old962).code);
        then_ = _trace(data);
        vm.revertToState(snap);
        assertEq(keccak256(address(clearing).code), codeNow, "round 2 code restored");
    }

    function _assertSame(Trace memory a, Trace memory b) internal pure {
        assertEq(a.ok, b.ok, "success");
        assertEq(a.ret, b.ret, "return or revert data");
        assertEq(a.logs, b.logs, "every log");
        assertEq(a.state, b.state, "solver and vault state");
    }

    function _execSingle(PairClearinghouse.Intent memory s, bytes memory sig, uint256 q, uint256 fee)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(PairClearinghouse.executeSingle, (s, sig, PairClearinghouse.SingleFillPlan(q, fee)));
    }

    function _execPair(
        PairClearinghouse.Intent memory a,
        PairClearinghouse.Intent memory b,
        bytes memory sigA,
        bytes memory sigB,
        PairClearinghouse.FillPlan memory plan
    ) internal pure returns (bytes memory) {
        return abi.encodeCall(PairClearinghouse.execute, (a, b, sigA, sigB, plan));
    }

    function _value0(uint256 amount0) internal pure returns (uint256) {
        return FullMath.mulDiv(amount0, QUOTE, 1e18);
    }

    function _fund(address who) internal {
        coin0.mint(who, 100 ether);
        coin1.mint(who, 200_000e6);
        vm.startPrank(who);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vm.stopPrank();
    }

    // ============================================== claim 1: no flow, same as 962e602

    /// @dev Eight no-flow settlements, each run from the same state against both clearinghouses:
    /// success, return or revert data, every log in order, the solver's balances and both vaults'
    /// full state are identical.
    function test_held_noFlowClearinghousePathIsByteIdenticalTo962e602() public {
        PairClearinghouse.Intent memory s0 = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory s1 = intent(false, false, 1600e6, 0.79 ether);
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        bytes[8] memory calls = [
            _execSingle(s0, sign(s0, MANAGER_KEY_1), 1995e6 + 7, 3e6),
            _execSingle(s1, sign(s1, MANAGER_KEY_2), 0.8 ether + 3, 0),
            _execPair(a, b, sa, sb, PairClearinghouse.FillPlan(false, 1994e6 + 3, 0.7976 ether + 5, 1e6, 2e6)),
            _execPair(a, b, sa, sb, crossedFill()),
            _execPair(a, b, sa, sb, PairClearinghouse.FillPlan(true, 398_800_000, 1, 0, 0)),
            _execSingle(s0, sign(s0, MANAGER_KEY_1), 1989e6, 0),
            _execSingle(s0, sign(s0, MANAGER_KEY_1), 0, 0),
            _execSingle(s0, sign(s0, MANAGER_KEY_1), 1995e6, 5e6 + 1)
        ];
        bool[8] memory ok = [true, true, true, true, false, false, false, false];
        bytes4[8] memory err = [
            bytes4(0),
            bytes4(0),
            bytes4(0),
            bytes4(0),
            PairClearinghouse.InvalidFill.selector,
            PairClearinghouse.MinimumOutput.selector,
            PairClearinghouse.InvalidFill.selector,
            PairClearinghouse.ExcessFee.selector
        ];
        for (uint256 i; i < 8; ++i) {
            (Trace memory n, Trace memory o) = _both(calls[i]);
            _assertSame(n, o);
            assertEq(n.ok, ok[i]);
            if (!ok[i]) assertEq(bytes4(n.ret), err[i]);
        }
    }

    /// @dev The peer rests a partly filled flow and vault1 has none. vault1's leg (residual,
    /// matched, cost, before and after) is identical at both commits; only the flow leg differs,
    /// and only by the scaled residual payment.
    function test_held_noFlowLegBesideAFlowPeerIsUnchangedFrom962e602() public {
        PairClearinghouse.Intent memory b = _open(false, false, 1600e6, 0.79 ether);
        _swap(true, -0.2 ether);
        (, uint256 c1) = _claims(vault2);
        uint256 flowSold = 1600e6 - c1;
        assertGt(flowSold, 0);
        PairClearinghouse.Intent memory a = intent(true, true, 0.5 ether, 990e6);
        uint256 quoteB = 0.3 ether;
        (Trace memory n, Trace memory o) = _both(
            _execPair(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 0, quoteB, 0, 0))
        );
        assertTrue(n.ok && o.ok);
        assertEq(n.leg1, o.leg1, "vault1's VaultSettled is byte-identical");
        Settled memory ln = abi.decode(n.leg2, (Settled));
        Settled memory lo = abi.decode(o.leg2, (Settled));
        assertEq(ln.residualSell, lo.residualSell);
        assertEq(lo.residualBuy, quoteB, "962e602: the plan value");
        uint256 unmatched = 1600e6 - ln.matchedSell;
        assertEq(ln.residualBuy, FullMath.mulDivRoundingUp(quoteB, ln.residualSell, unmatched), "round 2: scaled");
        emit log_named_uint("vault2 residualSell", ln.residualSell);
        emit log_named_uint("vault2 residualBuy at 962e602", lo.residualBuy);
        emit log_named_uint("vault2 residualBuy at 64240ce", ln.residualBuy);
    }

    // ===================== a resting flow settles only with its curator's Intent signature (3.3)

    /// @dev The curator's keeper opens a flow (1 ETH, floor 1990 USDC, fee cap 5 USDC). The
    /// FlowIntent is then public calldata. A searcher holding only that cannot settle the flow in
    /// the same block, with no signature or with the FlowIntent signature: the order rests and one
    /// public swap buys it at spot plus the pool fee. Whoever holds the curator's Intent signature
    /// settles at the signed floor and takes the fee cap, exactly as with any signed Intent.
    function test_aFreshFlowSettlesAtItsFloorOnlyForTheHolderOfTheIntentSignature() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory consent = signFlow(a, MANAGER_KEY_1);
        _fund(searcher);
        uint256 s0 = coin0.balanceOf(searcher);
        uint256 s1 = coin1.balanceOf(searcher);
        clearing.openFlow(a, consent);

        vm.startPrank(searcher);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, consent, PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        vm.stopPrank();
        assertTrue(_isOpen(vault1), "the flow stays open");
        assertTrue(_orderActive(0), "the order rests");
        assertEq(coin0.balanceOf(searcher), s0, "the searcher got nothing");
        assertEq(coin1.balanceOf(searcher), s1, "and paid nothing");

        uint256 snap = vm.snapshotState();
        BalanceDelta d = _swap(false, int256(1 ether));
        uint256 publicPaid = uint256(int256(-d.amount1()));
        (uint256 rested0,) = _claims(vault1);
        assertEq(rested0, 0, "the resting order: the public bought the whole order");
        vm.revertToState(snap);

        uint256 budget = vault1.remainingBudgetQuote();
        bytes memory signature = sign(a, MANAGER_KEY_1);
        vm.recordLogs();
        vm.prank(searcher);
        clearing.executeSingle(a, signature, PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 got0 = coin0.balanceOf(searcher) - s0;
        int256 net1 = int256(coin1.balanceOf(searcher)) - int256(s1);
        assertEq(got0, 1 ether, "the holder of the Intent signature bought the whole leg");
        assertEq(net1, -int256(1985e6), "at the signed floor, less the signed fee cap");
        assertFalse(_isOpen(vault1));
        Settled memory leg = _settled(logs, address(vault1));
        uint256 vaultNet = 1990e6 - 5e6;
        emit log_named_uint("public fill would have paid the vault, token1", publicPaid);
        emit log_named_uint("vault received from the signature holder net of the fee, token1", vaultNet);
        emit log_named_uint("budget charged, token1", budget - vault1.remainingBudgetQuote());
        emit log_named_uint("VaultSettled.chargedCostQuote", leg.charged);
        assertGt(publicPaid, vaultNet + 20e6);
        assertApproxEqAbs(leg.charged, 15e6, 10, "cost: 10 below the reference plus the 5 fee");
    }

    /// @dev Two complementary flows rest. A searcher holding only the two FlowIntents cannot resume
    /// them, with no signature, with one Intent signature or with the FlowIntent signatures. The
    /// holder of both Intent signatures settles, crossed at the reference at no cost to either vault.
    function test_twoRestingFlowsCannotBeUncrossedWithoutBothIntentSignatures() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = _open(false, false, 2000e6, 0.995 ether);
        _fund(searcher);
        uint256 s0 = coin0.balanceOf(searcher);
        uint256 s1 = coin1.balanceOf(searcher);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        PairClearinghouse.FillPlan memory uncrossed = PairClearinghouse.FillPlan(false, 1990e6, 0.995 ether, 5e6, 5e6);

        bytes memory fa = signFlow(a, MANAGER_KEY_1);
        bytes memory fb = signFlow(b, MANAGER_KEY_2);
        vm.startPrank(searcher);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, "", "", uncrossed);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, "", uncrossed);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, "", sb, uncrossed);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, fa, fb, uncrossed);
        vm.stopPrank();
        assertTrue(_isOpen(vault1) && _isOpen(vault2), "both flows stay open");
        assertEq(coin0.balanceOf(searcher), s0);
        assertEq(coin1.balanceOf(searcher), s1);

        vm.recordLogs();
        clearing.execute(a, b, sa, sb, PairClearinghouse.FillPlan(true, 0, 0, 0, 0));
        Vm.Log[] memory crossed = vm.getRecordedLogs();
        uint256 chargedCrossed = _settled(crossed, address(vault1)).charged + _settled(crossed, address(vault2)).charged;
        emit log_named_uint("both vaults charged, crossed at the reference by the signature holder", chargedCrossed);
        assertLe(chargedCrossed, 20, "crossing costs neither vault anything");
        assertFalse(_isOpen(vault1) || _isOpen(vault2));
    }

    /// @dev A flow the public filled entirely: a stranger holding nothing cannot settle it, so it
    /// cannot take the fee cap. The holder of the Intent signature settles it with a zero residual.
    function test_aStrangerCannotTakeTheFeeCapFromAFullyFilledFlow() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _swap(false, int256(1 ether));
        assertEq(coin0.balanceOf(stranger) + coin1.balanceOf(stranger), 0, "the stranger holds nothing");
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        vm.startPrank(stranger);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", PairClearinghouse.SingleFillPlan(0, 5e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, flowSig, PairClearinghouse.SingleFillPlan(0, 5e6));
        vm.stopPrank();
        assertEq(coin0.balanceOf(stranger) + coin1.balanceOf(stranger), 0, "and still holds nothing");
        assertTrue(_isOpen(vault1));

        vm.recordLogs();
        vm.prank(stranger);
        clearing.executeSingle(a, signature, PairClearinghouse.SingleFillPlan(0, 5e6));
        Settled memory leg = _settled(vm.getRecordedLogs(), address(vault1));
        assertEq(leg.residualSell, 0);
        assertEq(leg.fee, 5e6);
        assertEq(coin1.balanceOf(stranger), 5e6, "the fee goes to whoever holds the signature");
        assertFalse(_isOpen(vault1));
    }

    /// @dev vault2's curator holds vault1's public FlowIntent and a vault2 Intent of its own. It
    /// cannot settle vault1's flow: not with no signature, not with its own key over vault1's
    /// Intent, not with vault1's FlowIntent signature. Neither vault moves.
    function test_thePeerCuratorCannotSettleVault1sFlowWithoutVault1sIntentSignature() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        address curator2 = _curator(false);
        _fund(curator2);
        PairClearinghouse.Intent memory b = intent(false, false, 2000e6, 1.0075 ether);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        PairClearinghouse.FillPlan memory plan = PairClearinghouse.FillPlan(false, 1990e6, 1.0075 ether, 5e6, 0);
        bytes memory ownKey = sign(a, MANAGER_KEY_2);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        (uint256 v1a0, uint256 v1a1) = vault1.totalAssets();
        (uint256 v2a0, uint256 v2a1) = vault2.totalAssets();
        vm.startPrank(curator2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, "", sb, plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, ownKey, sb, plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, flowSig, sb, plan);
        vm.stopPrank();
        (uint256 v1b0, uint256 v1b1) = vault1.totalAssets();
        (uint256 v2b0, uint256 v2b1) = vault2.totalAssets();
        assertEq(v1b0, v1a0);
        assertEq(v1b1, v1a1);
        assertEq(v2b0, v2a0);
        assertEq(v2b1, v2a1);
        assertTrue(_isOpen(vault1));
        assertFalse(clearing.nonceUsed(address(vault2), b.nonce), "vault2's intent is not spent");
    }

    // ============================================ held: amounts, identities and accounting

    function _legCost(bool sell0, uint256 sold, uint256 bought) internal pure returns (uint256) {
        uint256 vs = sell0 ? CrossingMath.valueCeil(sold, QUOTE) : sold;
        uint256 vb = sell0 ? bought : CrossingMath.valueFloor(bought, QUOTE);
        return vs > vb ? vs - vb : 0;
    }

    function _checkLeg(
        Vm.Log[] memory logs,
        PairClearinghouse.Intent memory x,
        uint256 quote,
        uint256 fee,
        uint256 filledSold,
        uint256 filledBought
    ) internal view {
        Settled memory s = _settled(logs, x.vault);
        (uint256 n, uint256 fSell, uint256 fBuy) = FlowLogs.flowSettled(logs, address(clearing), x.vault);
        assertEq(n, 1);
        assertEq(fSell, filledSold, "FlowSettled.flowSell is what the hook sold");
        assertEq(fBuy, filledBought, "FlowSettled.flowBuy is what the hook paid");
        assertEq(s.sold, x.sellAmount - fSell, "sold == sellAmount - flowSell");
        assertEq(s.sold, s.matchedSell + s.residualSell, "sold == matchedSell + residualSell");
        uint256 unmatched = x.sellAmount - s.matchedSell;
        uint256 want = fSell == 0 ? quote : FullMath.mulDivRoundingUp(quote, s.residualSell, unmatched);
        assertEq(s.residualBuy, want, "ceil(quote * residualSell / unmatched)");
        assertLe(s.residualBuy, quote, "never above the quote");
        assertGe(fBuy + s.matchedBuy + s.residualBuy, x.minBuyAmount, "total minimum");
        assertGe(
            s.matchedBuy + s.residualBuy,
            FullMath.mulDivRoundingUp(x.minBuyAmount, x.sellAmount - fSell, x.sellAmount),
            "pro rata minimum"
        );
        uint256 cost = _legCost(x.sellToken0, s.matchedSell, s.matchedBuy)
            + _legCost(x.sellToken0, s.residualSell, s.residualBuy) + fee;
        uint256 flowLoss = _flowLoss(logs, x.vault);
        uint256 beforeV = _value0(s.before0) + s.before1;
        uint256 afterV = _value0(s.after0) + s.after1;
        uint256 actual = beforeV > afterV ? beforeV - afterV : 0;
        uint256 charged = cost > actual ? cost + flowLoss : actual + flowLoss;
        assertEq(s.charged, charged, "charged = max(cost, loss) + flowLoss");
        // what the vault received, valued at the reference, against the charge
        uint256 out = x.sellToken0 ? _value0(s.sold) : s.sold;
        uint256 inn = x.sellToken0 ? s.matchedBuy + s.residualBuy : _value0(s.matchedBuy + s.residualBuy);
        int256 expected = int256(beforeV) - int256(out) + int256(inn) - int256(fee);
        assertApproxEqAbs(int256(afterV), expected, 10, "after = before - sold + bought - fee");
        assertLe(s.charged, cost + flowLoss + 10);
    }

    /// @dev Both vaults rest flows and both are partly filled. Settled once crossed and once
    /// uncrossed, with fees: every leg identity, the scaled payment, both minimums, the charged
    /// cost and the value the vault actually received agree.
    function test_held_bothFlowsPartlyFilledLegIdentitiesAndChargeMatchTheVault() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = _open(false, false, 1600e6, 0.79 ether);
        vm.recordLogs();
        _swap(false, -500e6);
        _swap(true, -0.1 ether);
        Vm.Log[] memory fills = vm.getRecordedLogs();
        (uint256 aSold, uint256 aBought) = FlowLogs.orderFills(fills, address(liquidityHook), address(vault1));
        (uint256 bSold, uint256 bBought) = FlowLogs.orderFills(fills, address(liquidityHook), address(vault2));
        assertGt(aSold, 0);
        assertGt(bSold, 0);
        uint256 snap = vm.snapshotState();

        // crossed: vault2's remainder binds, vault1 keeps a residual
        int256 t0 = int256(coin0.balanceOf(address(this)));
        int256 t1 = int256(coin1.balanceOf(address(this)));
        vm.recordLogs();
        clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 1000e6, 7, 2e6, 3e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _checkLeg(logs, a, 1000e6, 2e6, aSold, aBought);
        _checkLeg(logs, b, 7, 3e6, bSold, bBought);
        Settled memory la = _settled(logs, address(vault1));
        Settled memory lb = _settled(logs, address(vault2));
        assertEq(int256(coin0.balanceOf(address(this))) - t0, int256(la.residualSell) - int256(lb.residualBuy));
        assertEq(
            int256(coin1.balanceOf(address(this))) - t1,
            int256(lb.residualSell) - int256(la.residualBuy) + 5e6,
            "the solver's token1: residual, quote and both fees"
        );
        vm.revertToState(snap);

        // uncrossed: both residuals go to the solver
        vm.recordLogs();
        clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(false, 2000e6, 0.8 ether, 0, 5e6));
        logs = vm.getRecordedLogs();
        _checkLeg(logs, a, 2000e6, 0, aSold, aBought);
        _checkLeg(logs, b, 0.8 ether, 5e6, bSold, bBought);
    }

    /// @dev Fuzz over the fill size, the quote and the side: a resume either pays exactly
    /// ceil(quote * left / sellAmount) for exactly what is left, or reverts for the rule that the
    /// scaled amount breaks.
    function testFuzz_held_singleResumePaysTheScaledQuoteForWhatIsLeft(uint256 fillSeed, uint256 quoteSeed, bool sell0)
        public
    {
        PairClearinghouse.Intent memory a = sell0
            ? _open(true, true, 1 ether, 1990e6)
            : _open(true, false, 2000e6, 0.995 ether);
        uint256 value = sell0 ? 2000e6 : 1 ether;
        if (sell0) _swap(false, -int256(bound(fillSeed, 1, 2200e6)));
        else _swap(true, -int256(bound(fillSeed, 1, 1.1 ether)));
        (uint256 c0, uint256 c1) = _claims(vault1);
        uint256 left = sell0 ? c0 : c1;
        uint256 flowSold = a.sellAmount - left;
        uint256 quote = bound(quoteSeed, 0, value * 11 / 10);
        uint256 want = flowSold == 0 ? quote : FullMath.mulDivRoundingUp(quote, left, a.sellAmount);
        uint256 floor = FullMath.mulDivRoundingUp(a.minBuyAmount, left, a.sellAmount);
        int256 s0 = int256(coin0.balanceOf(address(this)));
        int256 s1 = int256(coin1.balanceOf(address(this)));
        bytes memory signature = sign(a, MANAGER_KEY_1);
        if ((left == 0) != (want == 0)) {
            vm.expectRevert(PairClearinghouse.InvalidFill.selector);
        } else if (want < floor) {
            vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        }
        clearing.executeSingle(a, signature, _single(quote));
        if ((left == 0) != (want == 0) || want < floor) return;
        int256 d0 = int256(coin0.balanceOf(address(this))) - s0;
        int256 d1 = int256(coin1.balanceOf(address(this))) - s1;
        if (sell0) {
            assertEq(d0, int256(left), "the solver gets what is left");
            assertEq(d1, -int256(want), "and pays the scaled quote");
        } else {
            assertEq(d1, int256(left));
            assertEq(d0, -int256(want));
        }
        assertLe(want, quote);
    }

    /// @dev A third party transfers 5,000 USDC of buy-token claims to the vault before a hostile
    /// resume. The gift counts as bought and alone carries the total minimum, but the resumer
    /// still pays the pro rata floor on what is left, with and without a public fill.
    function test_held_buyClaimGiftDoesNotLowerWhatAResumerMustPay() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _mintClaims(address(vault1), pool.currency1, 5000e6);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        uint256 snap = vm.snapshotState();
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, signature, _single(1));
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, signature, _single(1990e6 - 1));
        clearing.executeSingle(a, signature, _single(1990e6));
        vm.revertToState(snap);

        _swap(false, -500e6);
        (uint256 left,) = _claims(vault1);
        uint256 floor = FullMath.mulDivRoundingUp(1990e6, left, 1 ether);
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, signature, _single(1989e6));
        uint256 s1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, signature, _single(1990e6));
        assertEq(s1 - coin1.balanceOf(address(this)), floor);
    }

    /// @dev A pause withdraws the hook's allowance into the held escrow; after unpausing, the
    /// resume counts the held amount as unsold and scales the quote by it.
    function test_held_resumeAfterPauseScalesByTheHeldEscrow() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _swap(false, -700e6);
        uint256 held = _allowance(vault1, true);
        vm.prank(_curator(true));
        vault1.setManagementPaused(true);
        _swap(false, -300e6);
        assertEq(_allowance(vault1, true), 0);
        vm.prank(_curator(true));
        vault1.setManagementPaused(false);
        uint256 s0 = coin0.balanceOf(address(this));
        uint256 s1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), _single(2000e6));
        assertEq(coin0.balanceOf(address(this)) - s0, held, "the held escrow is the residual");
        assertEq(s1 - coin1.balanceOf(address(this)), FullMath.mulDivRoundingUp(2000e6, held, 1 ether));
    }

    /// @dev Extreme quotes: a fully filled flow settles with the largest quote and moves nothing;
    /// a one-atom residual against the largest quote asks the solver for the whole scaled amount,
    /// which it cannot pay, so nothing settles.
    function test_held_extremeQuotesScaleWithoutOverflow() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        uint256 snap = vm.snapshotState();
        _swap(false, int256(1 ether));
        uint256 s1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, signature, _single(type(uint256).max));
        assertEq(coin1.balanceOf(address(this)), s1, "nothing paid");
        vm.revertToState(snap);
        _swap(false, int256(1 ether - 1));
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1);
        vm.expectRevert();
        clearing.executeSingle(a, signature, _single(type(uint256).max));
        // one atom left, a one-atom quote: the solver pays ceil(1 * 1 / 1e18) = 1 for it
        uint256 t1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, signature, _single(1));
        assertEq(t1 - coin1.balanceOf(address(this)), 1);
    }

    // ===================== finding: in the pair path a peer fill dilutes the quote for the vault

    /// @dev vault1 rests 1 ETH (floor 1900) and is 0.3 ETH filled; vault2 rests 800 USDC and binds
    /// the crossing. A solver simulates and prices the whole unmatched part of vault1's leg at the
    /// reference (Amendment 2.4's meaning of the quote). A public swap that fills part of vault2's
    /// order lands first. The matched amount falls, vault1's unmatched part grows, and the same
    /// quote is spread over it: vault1 sells more ETH at a lower rate, below its own signed rate,
    /// and the settlement passes both minimums.
    function test_statedLimit_R2_peerFillGrowsTheResidualAndDilutesTheQuote() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1900e6);
        PairClearinghouse.Intent memory b = _open(false, false, 800e6, 0.38 ether);
        _swap(false, -600e6);
        (uint256 c0,) = _claims(vault1);
        uint256 flowSold = 1 ether - c0;
        // simulation: vault2's 800 USDC binds; 0.4 ETH crosses; the unmatched 0.6 ETH is priced at QUOTE
        (uint256 matchedSim,) = CrossingMath.cross(c0, 800e6, QUOTE);
        uint256 unmatchedSim = 1 ether - matchedSim;
        assertEq(unmatchedSim, 0.6 ether);
        uint256 quote = _value0(unmatchedSim);
        PairClearinghouse.FillPlan memory plan = PairClearinghouse.FillPlan(true, quote, 0, 0, 0);

        uint256 snap = vm.snapshotState();
        vm.recordLogs();
        clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), plan);
        Settled memory sim = _settled(vm.getRecordedLogs(), address(vault1));
        assertApproxEqAbs(sim.residualBuy, _value0(sim.residualSell), 1, "as simulated: the reference rate");
        vm.revertToState(snap);

        _swap(true, -0.05 ether);
        vm.recordLogs();
        clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), plan);
        Settled memory got = _settled(vm.getRecordedLogs(), address(vault1));
        uint256 rate = FullMath.mulDiv(got.residualBuy, 1e18, got.residualSell);
        uint256 shortfall = _value0(got.residualSell) - got.residualBuy;
        emit log_named_uint("flow sold, token0", flowSold);
        emit log_named_uint("residual simulated, token0", sim.residualSell);
        emit log_named_uint("residual at inclusion, token0", got.residualSell);
        emit log_named_uint("paid for it, token1", got.residualBuy);
        emit log_named_uint("rate, token1 per 1e18 token0 (QUOTE 2000e6, signed 1900e6)", rate);
        emit log_named_uint("shortfall against the quoted rate, token1", shortfall);
        assertGt(got.residualSell, sim.residualSell, "vault1 sells more");
        assertLt(rate, 1900e6, "below vault1's signed rate");
        assertGt(shortfall, 50e6);
    }

    /// @dev The same race for a vault with no flow: its quote is used untouched, so the peer's
    /// fill makes it sell more for the same total. Identical at 962e602 and at 64240ce.
    function test_statedLimit_R2_peerFillDilutesANoFlowVaultsQuoteAtBothCommits() public {
        PairClearinghouse.Intent memory b = _open(false, false, 800e6, 0.38 ether);
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1900e6);
        // simulated with vault2 unfilled: 0.4 ETH crosses, 0.6 ETH priced at the reference
        uint256 quote = 1200e6;
        _swap(true, -0.05 ether);
        (Trace memory n, Trace memory o) =
            _both(_execPair(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, quote, 0, 0, 0)));
        assertTrue(n.ok && o.ok);
        assertEq(n.leg1, o.leg1, "same at both commits");
        Settled memory got = abi.decode(n.leg1, (Settled));
        uint256 rate = FullMath.mulDiv(got.residualBuy, 1e18, got.residualSell);
        emit log_named_uint("residual at inclusion, token0 (0.6 ETH simulated)", got.residualSell);
        emit log_named_uint("paid for it, token1", got.residualBuy);
        emit log_named_uint("rate, token1 per 1e18 token0", rate);
        assertEq(got.residualBuy, quote);
        assertGt(got.residualSell, 0.6 ether);
        assertLt(rate, 1900e6, "below the signed rate");
    }

    /// @dev Controls for the dilution finding. (1) The same plan and peer fill at 962e602: there
    /// the solver overpaid. (2) With vault1's floor at 1990 the diluted settlement reverts.
    /// (3) With no peer fill at all, a lower quote alone sells the residual below the signed rate:
    /// the root cause is the joint matched-plus-residual floor, not the fill.
    function test_statedLimit_R2_dilutionControls() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1900e6);
        PairClearinghouse.Intent memory b = _open(false, false, 800e6, 0.38 ether);
        _swap(false, -600e6);
        uint256 snapFilled = vm.snapshotState();
        _swap(true, -0.05 ether);
        (Trace memory n, Trace memory o) =
            _both(_execPair(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 1200e6, 0, 0, 0)));
        assertTrue(n.ok && o.ok);
        Settled memory ln = abi.decode(n.leg1, (Settled));
        Settled memory lo = abi.decode(o.leg1, (Settled));
        assertEq(ln.residualSell, lo.residualSell);
        emit log_named_uint("(1) residual, token0", lo.residualSell);
        emit log_named_uint("(1) 962e602 paid, token1", lo.residualBuy);
        emit log_named_uint("(1) 64240ce paid, token1", ln.residualBuy);
        emit log_named_uint("(1) worth at the reference, token1", _value0(lo.residualSell));
        assertEq(lo.residualBuy, 1200e6, "962e602: the solver overpaid");
        assertGt(lo.residualBuy, _value0(lo.residualSell));
        assertLt(ln.residualBuy, _value0(ln.residualSell), "64240ce: the vault undersells");
        vm.revertToState(snapFilled);

        // (3) no peer fill; vault2 binds at 0.4 ETH; the solver quotes 1100 for the unmatched 0.6 ETH
        vm.recordLogs();
        clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 1100e6, 0, 0, 0));
        Settled memory l3 = _settled(vm.getRecordedLogs(), address(vault1));
        uint256 rate3 = FullMath.mulDiv(l3.residualBuy, 1e18, l3.residualSell);
        emit log_named_uint("(3) residual, token0", l3.residualSell);
        emit log_named_uint("(3) rate, no public fill involved", rate3);
        assertLt(rate3, 1900e6, "below the signed rate with no fill at all");
    }

    function test_held_dilutionRevertsUnderATightFloor() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = _open(false, false, 800e6, 0.398 ether);
        _swap(false, -600e6);
        _swap(true, -0.05 ether);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.execute(a, b, sa, sb, PairClearinghouse.FillPlan(true, 1200e6, 0, 0, 0));
    }

    /// @dev Two balanced flows, both fully crossed. Unfilled, only a zero quote for vault2 works.
    /// A dust public fill on vault1's order leaves vault2 (no fill, so no scaling) a small residual,
    /// and then only a non-zero quote works. No single plan survives the dust swap, and the same
    /// holds at 962e602.
    function test_statedLimit_R2_dustFillOnOneFlowFlipsThePeersInvalidFill() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = _open(false, false, 2000e6, 0.995 ether);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        bytes memory zeroQuote = _execPair(a, b, sa, sb, PairClearinghouse.FillPlan(true, 0, 0, 0, 0));
        bytes memory someQuote = _execPair(a, b, sa, sb, PairClearinghouse.FillPlan(true, 0, 1e15, 0, 0));
        (Trace memory n, Trace memory o) = _both(someQuote);
        assertFalse(n.ok || o.ok, "unfilled: a non-zero quote reverts");
        assertEq(bytes4(n.ret), PairClearinghouse.InvalidFill.selector);
        (n, o) = _both(zeroQuote);
        assertTrue(n.ok && o.ok, "unfilled: a zero quote settles");

        uint256 g = gasleft();
        _swap(false, -1e6);
        uint256 dustGas = g - gasleft();
        (uint256 c0,) = _claims(vault1);
        assertLt(c0, 1 ether, "the dust swap filled vault1's order");
        (n, o) = _both(zeroQuote);
        assertFalse(n.ok || o.ok, "after the dust fill a zero quote reverts");
        assertEq(bytes4(n.ret), PairClearinghouse.InvalidFill.selector);
        assertEq(bytes4(o.ret), PairClearinghouse.InvalidFill.selector);
        g = gasleft();
        (n, o) = _both(someQuote);
        assertTrue(n.ok, "after the dust fill a non-zero quote settles");
        emit log_named_uint("token0 the 1 USDC swap took from vault1's order", 1 ether - c0);
        emit log_named_uint("gas of the dust swap (test call frame)", dustGas);
        emit log_named_uint("gas of the pair settlement it defeats (successful run)", n.gas);
    }

    /// @dev The peer curator's route needs vault1's leg to be a resting flow: with a plain vault1
    /// Intent and no signature it reverts.
    function test_held_peerCuratorRouteNeedsAFlow() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = intent(false, false, 2000e6, 1.0075 ether);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.prank(_curator(false));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, "", sigB, PairClearinghouse.FillPlan(false, 1990e6, 1.0075 ether, 5e6, 0));
    }

    /// @dev The settle-at-the-floor path through both clearinghouses. With no signature 962e602
    /// settles and round 3 refuses; with the curator's Intent signature both settle identically.
    function test_floorResumeNeedsTheIntentSignatureWhere962e602NeededNone() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        (Trace memory n, Trace memory o) = _both(_execSingle(a, "", 1990e6, 5e6));
        assertTrue(o.ok, "962e602: no signature needed");
        assertFalse(n.ok, "round 3: refused");
        assertEq(bytes4(n.ret), PairClearinghouse.InvalidSignature.selector);
        (n, o) = _both(_execSingle(a, signature, 1990e6, 5e6));
        assertTrue(n.ok);
        _assertSame(n, o);
        _swap(false, int256(1 ether));
        (n, o) = _both(_execSingle(a, "", 0, 5e6));
        assertTrue(o.ok);
        assertFalse(n.ok);
        assertEq(bytes4(n.ret), PairClearinghouse.InvalidSignature.selector);
        (n, o) = _both(_execSingle(a, signature, 0, 5e6));
        assertTrue(n.ok);
        _assertSame(n, o);
    }

    /// @dev After a flow selling token0 closes, the one-atom token1 seed stays as a claim. With no
    /// flow open totalAssets counts no claims (a 1,000 USDC claim gift leaves it unchanged), and the
    /// next no-flow settlement leaves the atom where it is.
    function test_held_seedAtomStaysOutsideTheNextNoFlowSettlement() public {
        _open(true, true, 1 ether, 1990e6);
        vm.prank(_curator(true));
        vault1.closeFlow();
        (, uint256 c1) = _claims(vault1);
        assertEq(c1, 1, "the seed atom");
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        _mintClaims(address(vault1), pool.currency1, 1000e6);
        (uint256 u0, uint256 u1) = vault1.totalAssets();
        assertEq(u0, t0);
        assertEq(u1, t1, "no claim is counted with no flow open");
        _next(61);
        PairClearinghouse.Intent memory s = intent(true, true, 1 ether, 1990e6);
        s.nonce = 2;
        clearing.executeSingle(s, sign(s, MANAGER_KEY_1), _single(1995e6));
        (, c1) = _claims(vault1);
        assertEq(c1, 1000e6 + 1, "the seed and the gift stay claims");
    }

    /// @dev Double scaling: a solver that prices only what flow left (as VaultSettled reports it) is
    /// scaled again. With the fixture's 0.5% floor the pro rata minimum refuses it once flow sold
    /// more than 0.5%; after a 0.4% fill it passes and the vault receives the twice-scaled amount.
    function test_held_doubleScaledQuoteIsBoundedByTheProRataFloor() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory signature = sign(a, MANAGER_KEY_1);
        uint256 snap = vm.snapshotState();
        _swap(false, -1000e6);
        (uint256 left,) = _claims(vault1);
        uint256 preScaled = _value0(left);
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, signature, _single(preScaled));
        vm.revertToState(snap);

        _swap(false, -8e6);
        (left,) = _claims(vault1);
        preScaled = _value0(left);
        uint256 s1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, signature, _single(preScaled));
        uint256 paid = s1 - coin1.balanceOf(address(this));
        emit log_named_uint("left after a 0.4% fill, token0", left);
        emit log_named_uint("solver meant to pay, token1", preScaled);
        emit log_named_uint("vault received, token1", paid);
        emit log_named_uint("shortfall, token1", preScaled - paid);
        assertEq(paid, FullMath.mulDivRoundingUp(preScaled, left, 1 ether));
        assertGe(paid, FullMath.mulDivRoundingUp(1990e6, left, 1 ether), "still at or above the floor");
    }
}

/// @dev The same settle-at-the-floor path on the hook-referenced pair (cfg.oracle == address(0)).
contract RefuteR2SettlementSelfReferenceTest is FlowHookBase {
    address internal searcher = address(0x5EA4);

    function _intentNow(bool first, bool sell0, uint256 sell, uint256 minBuy)
        internal
        view
        returns (PairClearinghouse.Intent memory a)
    {
        a = intent(first, sell0, sell, minBuy);
        (uint256 price,,) = liquidityHook.read();
        a.minPriceWad = price * 999 / 1000;
        a.maxPriceWad = price * 1001 / 1000 + 1;
        a.validAfter = uint64(vm.getBlockTimestamp());
        a.deadline = uint64(vm.getBlockTimestamp() + 600);
    }

    /// @dev A searcher holding only the public FlowIntent cannot settle the fresh flow; the order
    /// rests and one public swap buys it. The holder of the Intent signature settles at the floor.
    function test_aFreshFlowOnTheHookReferencedPairSettlesOnlyForTheHolderOfTheIntentSignature() public {
        _activateBoth();
        _next(1); // a FlowIntent on this pair starts after the opening second (Amendment 4.1)
        PairClearinghouse.Intent memory a = _intentNow(true, true, 1 ether, 1990e6);
        bytes memory consent = signFlow(a, MANAGER_KEY_1);
        (uint256 price,,) = liquidityHook.read();
        coin1.mint(searcher, 1990e6);
        vm.prank(searcher);
        coin1.approve(address(clearing), type(uint256).max);
        clearing.openFlow(a, consent);

        vm.startPrank(searcher);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, consent, PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        vm.stopPrank();
        (bool open,,,,,) = vault1.flow();
        assertTrue(open, "the order rests");

        uint256 snap = vm.snapshotState();
        BalanceDelta d = _swapExact(false, int256(1 ether));
        uint256 publicPaid = uint256(int256(-d.amount1()));
        (uint256 rested0,) = _claims(vault1);
        assertEq(rested0, 0, "one public swap bought the whole resting order");
        vm.revertToState(snap);

        bytes memory signature = sign(a, MANAGER_KEY_1);
        vm.prank(searcher);
        clearing.executeSingle(a, signature, PairClearinghouse.SingleFillPlan(1990e6, 5e6));
        assertEq(coin0.balanceOf(searcher), 1 ether, "the signature holder bought the whole leg at the floor");
        assertEq(coin1.balanceOf(searcher), 5e6, "and took the signed fee cap");
        (open,,,,,) = vault1.flow();
        assertFalse(open);
        uint256 worth = FullMath.mulDiv(1 ether, price, 1e18);
        emit log_named_uint("reference value of the leg, token1", worth);
        emit log_named_uint("public fill would have paid the vault, token1", publicPaid);
        emit log_named_uint("vault received from the signature holder net of the fee, token1", 1985e6);
        assertGt(publicPaid, 1985e6 + 15e6);
    }
}
