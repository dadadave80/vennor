// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {FlowHookBase} from "test/FlowHook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

/// @dev Decoders for the flow events, shared by both fixtures.
library FlowLogs {
    struct Leg {
        bool found;
        uint256 sold;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
    }

    function vaultSettled(Vm.Log[] memory logs, address clearing, address vault) internal pure returns (Leg memory leg) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (
                e.emitter != clearing || e.topics[0] != PairClearinghouse.VaultSettled.selector
                    || e.topics[2] != bytes32(uint256(uint160(vault)))
            ) continue;
            leg.found = true;
            (, leg.sold, leg.matchedSell, leg.matchedBuy, leg.residualSell, leg.residualBuy) =
                abi.decode(e.data, (uint256, uint256, uint256, uint256, uint256, uint256));
        }
    }

    function flowSettled(Vm.Log[] memory logs, address clearing, address vault)
        internal
        pure
        returns (uint256 count, uint256 flowSell, uint256 flowBuy)
    {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (
                e.emitter != clearing || e.topics[0] != PairClearinghouse.FlowSettled.selector
                    || e.topics[2] != bytes32(uint256(uint160(vault)))
            ) continue;
            ++count;
            (flowSell, flowBuy) = abi.decode(e.data, (uint256, uint256));
        }
    }

    function countTopic(Vm.Log[] memory logs, address emitter, bytes32 topic) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == emitter && logs[i].topics[0] == topic) ++n;
        }
    }

    /// @dev Sums the hook's OrderFilled events for one vault.
    function orderFills(Vm.Log[] memory logs, address hook, address vault)
        internal
        pure
        returns (uint256 sold, uint256 bought)
    {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (
                e.emitter != hook || e.topics[0] != VennorHook.OrderFilled.selector
                    || e.topics[1] != bytes32(uint256(uint160(vault)))
            ) continue;
            (uint256 s, uint256 b) = abi.decode(e.data, (uint256, uint256));
            sold += s;
            bought += b;
        }
    }

    function flowClosed(Vm.Log[] memory logs, address vault)
        internal
        pure
        returns (bytes32 id, uint256 sold, uint256 bought, uint256 loss)
    {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (e.emitter != vault || e.topics[0] != StrategyVault.FlowClosed.selector) continue;
            id = e.topics[1];
            (sold, bought, loss) = abi.decode(e.data, (uint256, uint256, uint256));
        }
    }
}

/// @dev Flow lifecycle on the external-oracle fixture (reference fixed at QUOTE).
contract FlowLifecycleTest is NativeFixture, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    address internal trader = address(0x7777);
    address internal stranger = address(0xBEEF);
    address internal holder = address(0x3333);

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

    // ------------------------------------------------------------- helpers

    function _swap(bool zeroForOne, int256 amount) internal returns (BalanceDelta delta) {
        vm.prank(trader);
        delta = router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _next(uint256 secs) internal {
        vm.warp(vm.getBlockTimestamp() + secs);
        vm.roll(vm.getBlockNumber() + 1);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
    }

    function _claims(StrategyVault v) internal view returns (uint256 c0, uint256 c1) {
        c0 = core.balanceOf(address(v), uint160(address(coin0)));
        c1 = core.balanceOf(address(v), uint160(address(coin1)));
    }

    function _allowance(StrategyVault v, bool sell0) internal view returns (uint256) {
        return core.allowance(address(v), address(liquidityHook), uint160(address(sell0 ? coin0 : coin1)));
    }

    function _isOpen(StrategyVault v) internal view returns (bool open) {
        (open,,,,,) = v.flow();
    }

    function _orderActive(uint256 i) internal view returns (bool active) {
        (active,,,) = liquidityHook.orders(i);
    }

    function _curator(bool first) internal view returns (address) {
        return vm.addr(first ? MANAGER_KEY_1 : MANAGER_KEY_2);
    }

    function _open(bool first, bool sell0, uint256 sell, uint256 minBuy)
        internal
        returns (PairClearinghouse.Intent memory a)
    {
        a = intent(first, sell0, sell, minBuy);
        clearing.openFlow(a, signFlow(a, first ? MANAGER_KEY_1 : MANAGER_KEY_2));
    }

    function _single(uint256 residualBuy) internal pure returns (PairClearinghouse.SingleFillPlan memory) {
        return PairClearinghouse.SingleFillPlan(residualBuy, 0);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    /// @dev Anyone can hold claims and move them by plain ERC-6909 transfer.
    function _donateClaims(StrategyVault v, bool zero, uint256 amount) internal {
        core.unlock(abi.encode(address(this), zero ? pool.currency0 : pool.currency1, amount));
        core.transfer(address(v), uint160(address(zero ? coin0 : coin1)), amount);
    }

    // ---------------------------------------------- a. the judge's PoCs, fixed

    function test_pauseStopsFills() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        vm.prank(_curator(true));
        vault1.setManagementPaused(true);
        assertEq(_allowance(vault1, true), 0, "pause withdraws the hook's allowance");
        _swap(false, -500e6);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 1 ether, "nothing filled while paused");
        assertEq(c1, 1, "the seed only");
        assertTrue(_isOpen(vault1), "the flow stays open, and counted, until it is closed");
        assertFalse(_orderActive(0), "the hook dropped the order at its first look");
        // pinned: unpausing does not restore the allowance, so the order stays dead
        vm.prank(_curator(true));
        vault1.setManagementPaused(false);
        assertEq(_allowance(vault1, true), 0);
        _swap(false, -500e6);
        (c0,) = _claims(vault1);
        assertEq(c0, 1 ether);
        // the open flow can still be settled once management is live again
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1));
    }

    function test_secondIntentCannotRunOnTopOfOpenFlow() public {
        (uint256 t0,) = vault1.totalAssets();
        PairClearinghouse.Intent memory x = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(x, MANAGER_KEY_1);
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        uint256 flowSold = 1 ether - c0;
        assertGt(flowSold, 0);
        PairClearinghouse.Intent memory y = intent(true, true, 1 ether, 1990e6);
        y.nonce = 2;
        bytes memory sigY = sign(y, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(y, sigY, _single(2000e6));
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.execute(y, b, sigY, sigB, PairClearinghouse.FillPlan(true, 0, 0.049 ether, 0, 0));
        assertFalse(clearing.nonceUsed(address(vault1), 2));
        // only the opening intent settles, and the vault sells its one signed amount
        clearing.executeSingle(x, resumeSig, _single(1990e6));
        (uint256 u0,) = vault1.totalAssets();
        assertGe(t0 - u0, 1 ether);
        assertLe(t0 - u0, 1 ether + 4, "one signed sellAmount left, plus position rounding");
        // the settlement moved the epoch, so the sibling intent is dead
        vm.expectRevert(StrategyVault.StaleEpoch.selector);
        clearing.executeSingle(y, sigY, _single(2000e6));
    }

    function test_dustExitClosesFlowAndNextFlowOpens() public {
        _open(true, true, 1 ether, 1990e6);
        uint256 epoch = vault1.positionEpoch();
        vm.prank(investor1);
        vault1.exit(1, investor1, 0, 0);
        assertFalse(_isOpen(vault1));
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
        assertEq(_allowance(vault1, true), 0);
        assertFalse(_orderActive(0));
        assertEq(vault1.positionEpoch(), epoch + 1);
        PairClearinghouse.Intent memory b = intent(true, true, 0.5 ether, 990e6);
        b.nonce = 2;
        bytes32 id = clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        (bool open,,,,, bytes32 stored) = vault1.flow();
        assertTrue(open);
        assertEq(stored, id);
    }

    function test_expiredFlowClosedByAnyoneThenNextFlowOpens() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        uint256 epoch = vault1.positionEpoch();
        _next(a.deadline + 1 - vm.getBlockTimestamp());
        vm.prank(stranger);
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
        assertEq(vault1.positionEpoch(), epoch, "nothing filled, the epoch is kept");
        PairClearinghouse.Intent memory b = intent(true, true, 0.5 ether, 990e6);
        b.nonce = 2;
        b.validAfter = uint64(vm.getBlockTimestamp());
        b.deadline = uint64(vm.getBlockTimestamp() + 600);
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        assertTrue(_isOpen(vault1), "no atomic session was needed");
    }

    function test_solverCannotTakeFlowSurplus() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        uint256 rest = 1 ether - flowSold;
        uint256 floor = FullMath.mulDivRoundingUp(1990e6, rest, 1 ether);
        // the PoC's plan meets only the total minimum, pricing the residual below the signed rate
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6 - 500e6));
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, resumeSig, _single(FullMath.mulDiv(floor - 1, 1 ether, rest)));
        uint256 solver0 = coin0.balanceOf(address(this));
        uint256 solver1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertEq(coin0.balanceOf(address(this)) - solver0, rest);
        assertEq(solver1 - coin1.balanceOf(address(this)), floor);
        assertGe(FullMath.mulDiv(floor, 1e18, rest), 1990e6, "the residual pays at least the signed rate");
    }

    function test_cancelNonceAfterOpenIsANoOp() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        vm.prank(_curator(true));
        clearing.cancelNonce(a.vault, a.nonce);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertLt(c0, 1 ether, "pinned: fills continue after cancelNonce, which cannot reach a spent nonce");
        uint256 snap = vm.snapshotState();
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1), "pinned: the flow still settles by its id, with the Intent signature");
        vm.revertToState(snap);
        // closeFlow is the curator's stop
        vm.prank(_curator(true));
        vault1.closeFlow();
        uint256 wallet0 = coin0.balanceOf(address(vault1));
        _swap(false, -500e6);
        assertEq(coin0.balanceOf(address(vault1)), wallet0);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, sig, _single(1990e6));
    }

    // --------------------------------------------------- b. consent and nonce

    function test_typeHashesAndFlowDigest() public view {
        assertEq(
            clearing.FLOW_INTENT_TYPEHASH(),
            keccak256(
                "FlowIntent(address vault,bytes32 poolId,bytes32 policyHash,uint256 positionEpoch,uint256 nonce,uint64 validAfter,uint64 deadline,int24 lower,int24 upper,bool sellToken0,uint256 sellAmount,uint256 minBuyAmount,uint128 minLiquidity,uint256 maxActionCostQuote,uint256 maxExplicitFeeQuote,uint256 minPriceWad,uint256 maxPriceWad)"
            )
        );
        assertEq(
            clearing.INTENT_TYPEHASH(),
            keccak256(
                "Intent(address vault,bytes32 poolId,bytes32 policyHash,uint256 positionEpoch,uint256 nonce,uint64 validAfter,uint64 deadline,int24 lower,int24 upper,bool sellToken0,uint256 sellAmount,uint256 minBuyAmount,uint128 minLiquidity,uint256 maxActionCostQuote,uint256 maxExplicitFeeQuote,uint256 minPriceWad,uint256 maxPriceWad)"
            )
        );
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("VennorClearinghouse"),
                keccak256("1"),
                block.chainid,
                address(clearing)
            )
        );
        bytes32 structHash = keccak256(abi.encode(clearing.FLOW_INTENT_TYPEHASH(), a));
        assertEq(clearing.hashFlowIntent(a), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        assertTrue(clearing.hashFlowIntent(a) != clearing.hashIntent(a));
    }

    function test_openFlowRejectsIntentSignature() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, sig);
        sig = signFlow(a, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, sig);
        assertFalse(clearing.nonceUsed(a.vault, a.nonce));
        assertFalse(_isOpen(vault1));
    }

    function test_settlementRejectsFlowIntentSignatureWithNoFlowOpen() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        bytes memory flowA = signFlow(a, MANAGER_KEY_1);
        bytes memory flowB = signFlow(b, MANAGER_KEY_2);
        bytes memory sigA = sign(a, MANAGER_KEY_1);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, flowA, _single(1995e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, flowA, sigB, crossedFill());
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sigA, flowB, crossedFill());
        assertFalse(clearing.nonceUsed(a.vault, a.nonce));
        assertFalse(clearing.nonceUsed(b.vault, b.nonce));
        clearing.execute(a, b, sigA, sigB, crossedFill());
    }

    function test_nonceSpentAtOpenAndOpenCannotRepeat() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        vm.expectEmit(true, true, false, true, address(clearing));
        emit PairClearinghouse.FlowOpened(clearing.hashFlowIntent(a), a.vault, a.nonce, QUOTE);
        clearing.openFlow(a, sig);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, sig);
        vm.prank(_curator(true));
        vault1.closeFlow();
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, sig);
        // a closed flow cannot be settled either
        bytes memory sigA = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, sigA, _single(1995e6));
    }

    function test_resumeNeedsTheIntentSignatureOverTheStoredDigest() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        PairClearinghouse.Intent memory other = intent(true, true, 1 ether, 1980e6);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(other, "", _single(1990e6));
        bytes memory sig = sign(other, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(other, sig, _single(1990e6));
        sig = signFlow(other, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(other, sig, _single(1990e6));
        // the stored intent settles only with the curator's Intent signature, by whoever holds it
        uint256 epoch = vault1.positionEpoch();
        coin1.mint(stranger, 1990e6);
        vm.startPrank(stranger);
        coin1.approve(address(clearing), 1990e6);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, flowSig, _single(1990e6));
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        vm.stopPrank();
        assertEq(coin0.balanceOf(stranger), 1 ether);
        assertFalse(_isOpen(vault1));
        assertEq(vault1.positionEpoch(), epoch + 1);
        assertEq(vault1.position().lower, a.lower);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
    }

    function test_resumeKeepsTimeFeeAndManagementChecks() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.ExcessFee.selector);
        clearing.executeSingle(a, resumeSig, PairClearinghouse.SingleFillPlan(1990e6, a.maxExplicitFeeQuote + 1));
        uint256 snap = vm.snapshotState();
        vm.prank(_curator(true));
        vault1.setManagementPaused(true);
        vm.expectRevert(StrategyVault.ManagementPaused.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        vm.revertToState(snap);
        _next(a.deadline + 1 - vm.getBlockTimestamp());
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
    }

    function test_differentIntentRevertsFlowActiveEverywhere() public {
        _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory y = intent(true, true, 0.5 ether, 990e6);
        y.nonce = 2;
        bytes memory flowY = signFlow(y, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.openFlow(y, flowY);
        bytes memory sigY = sign(y, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(y, sigY, _single(995e6));
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.execute(y, b, sigY, sigB, PairClearinghouse.FillPlan(true, 0, 0.049 ether, 0, 0));
        assertFalse(clearing.nonceUsed(address(vault1), 2));
        // vault1's flow does not lock the peer
        clearing.executeSingle(b, sigB, _single(0.8 ether));
        assertTrue(clearing.nonceUsed(address(vault2), b.nonce));
    }

    function test_noFlowSettlementEmitsTodaysEvents() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        vm.recordLogs();
        executePair(a, b, crossedFill());
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(FlowLogs.countTopic(logs, address(clearing), PairClearinghouse.FlowSettled.selector), 0);
        assertEq(FlowLogs.vaultSettled(logs, address(clearing), address(vault1)).sold, a.sellAmount);
        assertEq(FlowLogs.vaultSettled(logs, address(clearing), address(vault2)).sold, b.sellAmount);
        assertEq(FlowLogs.countTopic(logs, address(vault1), StrategyVault.FlowClosed.selector), 0);
    }

    // --------------------- b2. the solver pays for what is left (Amendment 2.4)

    /// @dev With no flow the plan's residualBuy is used untouched, exactly as before round 2: the
    /// solver pays the plan value, VaultSettled reports it, and a fully crossed leg that carries a
    /// non-zero quote still reverts InvalidFill.
    function test_noFlowResidualIsThePlanValueUntouched() public {
        uint256 snap = vm.snapshotState();
        PairClearinghouse.Intent memory s = intent(true, true, 1 ether, 1990e6);
        uint256 solver1 = coin1.balanceOf(address(this));
        vm.recordLogs();
        clearing.executeSingle(s, sign(s, MANAGER_KEY_1), _single(1995e6 + 7));
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(leg.residualSell, 1 ether);
        assertEq(leg.residualBuy, 1995e6 + 7);
        assertEq(solver1 - coin1.balanceOf(address(this)), 1995e6 + 7);
        vm.revertToState(snap);

        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        // no crossing: each leg pays its own quote
        _expectResiduals(
            a, b, PairClearinghouse.FillPlan(false, 1994e6 + 3, 0.7976 ether + 5, 0, 0), [uint256(1 ether), 1994e6 + 3, 1600e6, 0.7976 ether + 5]
        );
        vm.revertToState(snap);
        // crossed: b is fully crossed with a zero quote, a's remainder takes its quote untouched
        _expectResiduals(a, b, crossedFill(), [uint256(0.2 ether), 398_800_000, 0, 0]);
        vm.revertToState(snap);
        // a fully crossed leg with a non-zero quote reverts
        bytes memory sigA = sign(a, MANAGER_KEY_1);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidFill.selector);
        clearing.execute(a, b, sigA, sigB, PairClearinghouse.FillPlan(true, 398_800_000, 1, 0, 0));
    }

    /// @param want residualSell and residualBuy of a, then of b. a sells token0, b sells token1.
    function _expectResiduals(
        PairClearinghouse.Intent memory a,
        PairClearinghouse.Intent memory b,
        PairClearinghouse.FillPlan memory plan,
        uint256[4] memory want
    ) internal {
        int256 s0 = int256(coin0.balanceOf(address(this)));
        int256 s1 = int256(coin1.balanceOf(address(this)));
        vm.recordLogs();
        executePair(a, b, plan);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        FlowLogs.Leg memory la = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        FlowLogs.Leg memory lb = FlowLogs.vaultSettled(logs, address(clearing), address(vault2));
        assertEq(la.residualSell, want[0]);
        assertEq(la.residualBuy, want[1]);
        assertEq(lb.residualSell, want[2]);
        assertEq(lb.residualBuy, want[3]);
        assertEq(int256(coin0.balanceOf(address(this))) - s0, int256(want[0]) - int256(want[3]), "solver token0");
        assertEq(int256(coin1.balanceOf(address(this))) - s1, int256(want[2]) - int256(want[1]), "solver token1");
    }

    /// @dev A flow the public filled entirely settles with a non-zero quote, and the solver pays
    /// and receives nothing. Before round 2 this reverted InvalidFill.
    function test_fullyFilledFlowSettlesWithANonZeroQuoteAndThePlanPaysNothing() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, 1 ether);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 0, "fully filled");
        uint256 s0 = coin0.balanceOf(address(this));
        uint256 s1 = coin1.balanceOf(address(this));
        vm.recordLogs();
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        assertEq(leg.sold, 0);
        assertEq(leg.residualSell, 0);
        assertEq(leg.residualBuy, 0, "the quote scales to nothing");
        (, uint256 flowSell, uint256 flowBuy) = FlowLogs.flowSettled(logs, address(clearing), address(vault1));
        assertEq(flowSell, 1 ether);
        assertEq(flowBuy, uint256(int256(-d.amount1())));
        assertEq(coin0.balanceOf(address(this)), s0);
        assertEq(coin1.balanceOf(address(this)), s1, "the solver pays nothing");
        assertFalse(_isOpen(vault1));
        assertEq(vault1.position().lower, a.lower);
    }

    /// @dev A zero quote with something left to sell is still refused.
    function test_zeroQuoteWithSomethingLeftRevertsInvalidFill() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        vm.expectRevert(PairClearinghouse.InvalidFill.selector);
        clearing.executeSingle(a, resumeSig, _single(0));
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1));
    }

    /// @dev The denominator is sellAmount - matchedSell, never below flowSell. With the remainder
    /// fully crossed it equals flowSell and a non-zero quote scales to zero; with part of it crossed
    /// the quote covers the whole unmatched part and is scaled to what flow left of it.
    function test_flowRemainderCrossedScalesTheQuoteOverTheUnmatchedLeg() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        _swap(false, -600e6);
        (uint256 c0,) = _claims(vault1);
        uint256 flowSold = 1 ether - c0;
        uint256 snap = vm.snapshotState();

        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        vm.recordLogs();
        clearing.execute(a, b, resumeSig, sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 1990e6, 0.1 ether, 0, 0));
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(leg.matchedSell, c0, "all that flow left is crossed");
        assertEq(a.sellAmount - leg.matchedSell, flowSold, "the denominator equals flowSell");
        assertEq(leg.residualSell, 0);
        assertEq(leg.residualBuy, 0, "a non-zero quote scales to nothing");
        vm.revertToState(snap);

        b = intent(false, false, 400e6, 0.199 ether);
        uint256 quote = 1600e6;
        vm.recordLogs();
        clearing.execute(a, b, resumeSig, sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, quote, 0, 0, 0));
        leg = FlowLogs.vaultSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        uint256 unmatched = a.sellAmount - leg.matchedSell;
        assertGt(leg.matchedSell, 0);
        assertGt(unmatched, flowSold, "the denominator is above flowSell");
        assertEq(leg.residualSell, unmatched - flowSold);
        assertEq(leg.residualBuy, FullMath.mulDivRoundingUp(quote, leg.residualSell, unmatched));
    }

    /// @dev The pro rata minimum still refuses a whole-leg quote below the signed rate, even where
    /// what flow bought would carry the total minimum.
    function test_proRataMinimumRefusesAQuoteBelowTheSignedRate() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, -500e6);
        uint256 rest = 1 ether - uint256(int256(d.amount0()));
        uint256 quote = 1989e6;
        uint256 scaled = FullMath.mulDivRoundingUp(quote, rest, 1 ether);
        assertGe(500e6 + scaled, a.minBuyAmount, "the total minimum alone would pass");
        assertLt(scaled, FullMath.mulDivRoundingUp(1990e6, rest, 1 ether), "below the signed rate on what is left");
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, resumeSig, _single(quote));
        uint256 solver1 = coin1.balanceOf(address(this));
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertEq(solver1 - coin1.balanceOf(address(this)), FullMath.mulDivRoundingUp(1990e6, rest, 1 ether));
    }

    // ------------------------------------------------------------- c. close

    function test_closeByCuratorAtOnce() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        uint256 epoch = vault1.positionEpoch();
        uint256 budget = vault1.remainingBudgetQuote();
        uint64 last = vault1.lastRebalanceAt();
        uint256 wallet0 = coin0.balanceOf(address(vault1));
        VennorTypes.Position memory p = vault1.position();
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        vm.expectEmit(true, false, false, true, address(vault1));
        emit StrategyVault.FlowClosed(clearing.hashFlowIntent(a), 0, 0, 0);
        vm.prank(_curator(true));
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
        assertEq(_allowance(vault1, true), 0);
        assertFalse(_orderActive(0));
        assertEq(coin0.balanceOf(address(vault1)), wallet0 + 1 ether);
        assertEq(vault1.positionEpoch(), epoch, "nothing filled, the epoch is kept");
        assertEq(vault1.remainingBudgetQuote(), budget);
        assertEq(vault1.lastRebalanceAt(), last);
        VennorTypes.Position memory q = vault1.position();
        assertEq(abi.encode(q), abi.encode(p), "the position is not touched");
        (uint256 u0, uint256 u1) = vault1.totalAssets();
        assertEq(u0, t0);
        assertEq(u1, t1);
        vm.prank(_curator(true));
        vm.expectRevert(StrategyVault.InvalidState.selector);
        vault1.closeFlow();
    }

    /// @dev The order dies, the intent stops being live and a stranger may close, all at
    /// the same second: the first one after the deadline.
    function test_deadlineBoundaryIsOneSecond() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        _next(a.deadline - vm.getBlockTimestamp());
        assertEq(vm.getBlockTimestamp(), a.deadline);
        vm.prank(stranger);
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.closeFlow();
        uint256 snap = vm.snapshotState();
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertLt(c0, 1 ether, "at the deadline the order still fills");
        vm.revertToState(snap);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        vm.revertToState(snap);

        _next(1);
        _swap(false, -500e6);
        (c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "one second later it does not");
        vm.expectRevert(PairClearinghouse.IntentNotLive.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        vm.prank(stranger);
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
    }

    function test_deadlineCappedAtMandateExpiryAndCloseNeedsNoOracle() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.deadline = policy.expiry + 30 days;
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        (,, uint64 deadline,,,) = vault1.flow();
        assertEq(deadline, policy.expiry);
        (,, uint64 orderDeadline,) = liquidityHook.orders(0);
        assertEq(orderDeadline, policy.expiry);
        _next(policy.expiry - vm.getBlockTimestamp());
        vm.prank(stranger);
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.closeFlow();
        _next(1);
        refFeed.set(0, 0, 0);
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        assertEq(c0, 1 ether, "no fill after mandate expiry");
        vm.prank(stranger);
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
    }

    function test_closeWhilePausedWithDeadOracle() public {
        _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        uint256 epoch = vault1.positionEpoch();
        vm.prank(_curator(true));
        vault1.setManagementPaused(true);
        refFeed.set(0, 0, 0);
        vm.prank(stranger);
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.closeFlow();
        vm.prank(_curator(true));
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
        assertEq(vault1.positionEpoch(), epoch + 1);
    }

    function test_closeWithFillsBumpsEpochHonestFillsChargeNothing() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        uint256 epoch = vault1.positionEpoch();
        uint256 budget = vault1.remainingBudgetQuote();
        uint256 wallet0 = coin0.balanceOf(address(vault1));
        uint256 wallet1 = coin1.balanceOf(address(vault1));
        vm.expectEmit(true, false, false, true, address(vault1));
        emit StrategyVault.FlowClosed(clearing.hashFlowIntent(a), flowSold, 500e6, 0);
        vm.prank(_curator(true));
        vault1.closeFlow();
        assertEq(vault1.positionEpoch(), epoch + 1, "something filled, the epoch moves");
        assertEq(vault1.remainingBudgetQuote(), budget);
        assertEq(coin0.balanceOf(address(vault1)), wallet0 + 1 ether - flowSold);
        assertEq(coin1.balanceOf(address(vault1)), wallet1 + 500e6);
        // a new flow needs a fresh intent for the new epoch
        PairClearinghouse.Intent memory b = intent(true, true, 0.5 ether, 990e6);
        b.nonce = 2;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        assertTrue(_isOpen(vault1));
    }

    function test_closeChargesFlowLossToBudgetSaturating() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        // a faulty hook spends escrow without paying for it
        vm.prank(address(liquidityHook));
        core.transferFrom(address(vault1), address(0xdead), uint160(address(coin0)), 0.1 ether);
        uint256 budget = vault1.remainingBudgetQuote();
        uint256 loss = FullMath.mulDivRoundingUp(0.1 ether, QUOTE, 1e18);
        vm.expectEmit(true, false, false, true, address(vault1));
        emit StrategyVault.FlowClosed(clearing.hashFlowIntent(a), 0.1 ether, 0, loss);
        vm.prank(_curator(true));
        vault1.closeFlow();
        assertEq(vault1.remainingBudgetQuote(), budget - loss);
        // a loss above what is left of the budget empties it
        PairClearinghouse.Intent memory b = intent(true, true, 1 ether, 1990e6);
        b.nonce = 2;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        vm.prank(address(liquidityHook));
        core.transferFrom(address(vault1), address(0xdead), uint160(address(coin0)), 0.5 ether);
        assertGt(FullMath.mulDivRoundingUp(0.5 ether, QUOTE, 1e18), vault1.remainingBudgetQuote());
        _next(b.deadline + 1 - vm.getBlockTimestamp());
        vm.prank(stranger);
        vault1.closeFlow();
        assertEq(vault1.remainingBudgetQuote(), 0);
    }

    // -------------------------------------------------------------- d. exit

    function test_exitChargesFlowLossBeforeScalingTheBudget() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        vm.prank(address(liquidityHook));
        core.transferFrom(address(vault1), address(0xdead), uint160(address(coin0)), 0.1 ether);
        uint256 loss = FullMath.mulDivRoundingUp(0.1 ether, QUOTE, 1e18);
        uint256 budget = vault1.remainingBudgetQuote();
        uint256 supply = vault1.totalSupply();
        uint256 shares = supply / 4;
        vm.expectEmit(true, false, false, true, address(vault1));
        emit StrategyVault.FlowClosed(clearing.hashFlowIntent(a), 0.1 ether, 0, loss);
        vm.prank(investor1);
        vault1.exit(shares, investor1, 0, 0);
        assertEq(vault1.remainingBudgetQuote(), FullMath.mulDiv(budget - loss, supply - shares, supply));
    }

    struct Expected {
        uint256 out0;
        uint256 out1;
        uint256 rounding0;
        uint256 rounding1;
    }

    /// @dev The amounts totalAssets counts for `liquidity` of the position, and the pool pays on removal.
    function _principal(VennorTypes.Position memory p, uint128 liquidity, uint160 sqrtPrice)
        internal
        pure
        returns (uint256 a0, uint256 a1)
    {
        uint160 lower = TickMath.getSqrtPriceAtTick(p.lower);
        uint160 upper = TickMath.getSqrtPriceAtTick(p.upper);
        if (sqrtPrice < upper) {
            a0 = SqrtPriceMath.getAmount0Delta(sqrtPrice > lower ? sqrtPrice : lower, upper, liquidity, false);
        }
        if (sqrtPrice > lower) {
            a1 = SqrtPriceMath.getAmount1Delta(lower, sqrtPrice < upper ? sqrtPrice : upper, liquidity, false);
        }
    }

    /// @dev The exiting share of wallet, uncollected fees and both claim balances, rounded
    /// down, plus what the pool pays for the exiting share of liquidity.
    function _expectedExit(StrategyVault v, uint256 shares, uint256 supply) internal view returns (Expected memory e) {
        (uint256 t0, uint256 t1) = v.totalAssets();
        (uint256 c0, uint256 c1) = _claims(v);
        // the buy-side seed of the vault's one flow is neither counted nor paid out
        (, bool sell0,,,,) = v.flow();
        if (sell0) c1 -= 1;
        else c0 -= 1;
        uint256 w0 = coin0.balanceOf(address(v));
        uint256 w1 = coin1.balanceOf(address(v));
        VennorTypes.Position memory p = v.position();
        (uint160 sqrtPrice,,,) = core.getSlot0(pool.toId());
        (uint256 a0, uint256 a1) = _principal(p, p.liquidity, sqrtPrice);
        uint256 fees0 = t0 - w0 - c0 - a0;
        uint256 fees1 = t1 - w1 - c1 - a1;
        uint128 removed = uint128(FullMath.mulDiv(p.liquidity, shares, supply));
        (uint256 r0, uint256 r1) = _principal(p, removed, sqrtPrice);
        (uint256 k0, uint256 k1) = _principal(p, p.liquidity - removed, sqrtPrice);
        e.out0 = r0 + FullMath.mulDiv(w0 + fees0 + c0, shares, supply);
        e.out1 = r1 + FullMath.mulDiv(w1 + fees1 + c1, shares, supply);
        e.rounding0 = a0 - r0 - k0;
        e.rounding1 = a1 - r1 - k1;
    }

    /// @dev Hard constraint: with a flow open and partly filled, any shareholder exits for
    /// exactly their share, whatever the oracle, pause or mandate state.
    function testFuzz_exitWithPartlyFilledFlowPaysExactShare(uint256 sharesSeed, bool sell0, uint8 condition)
        public
    {
        if (sell0) {
            _open(true, true, 1 ether, 1990e6);
            _swap(false, -500e6);
        } else {
            _open(true, false, 2000e6, 0.99 ether);
            _swap(true, -0.1 ether);
        }
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertTrue(c0 != 0 && c1 != 0, "partly filled");
        condition %= 4;
        if (condition == 1 || condition == 3) {
            vm.prank(_curator(true));
            vault1.setManagementPaused(true);
        }
        if (condition >= 2) {
            vm.warp(policy.expiry + 1);
            refFeed.set(0, 0, 0);
        }
        uint256 supply = vault1.totalSupply();
        uint256 shares = bound(sharesSeed, 1, supply);
        vm.prank(investor1);
        vault1.transfer(holder, shares);
        Expected memory e = _expectedExit(vault1, shares, supply);
        if (e.out0 == 0 && e.out1 == 0) {
            // a share worth nothing in either asset is refused as before, and the flow is left as it was
            vm.prank(holder);
            vm.expectRevert(StrategyVault.MinimumNotMet.selector);
            vault1.exit(shares, holder, 0, 0);
            assertTrue(_isOpen(vault1));
            vm.prank(investor1);
            vault1.transfer(holder, supply - shares);
            shares = supply;
            e = _expectedExit(vault1, shares, supply);
        }
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        uint256 budget = vault1.remainingBudgetQuote();
        vm.prank(holder);
        (uint256 out0, uint256 out1) = vault1.exit(shares, holder, 0, 0);
        assertEq(out0, e.out0, "token0: exact share");
        assertEq(out1, e.out1, "token1: exact share");
        assertEq(coin0.balanceOf(holder), out0);
        assertEq(coin1.balanceOf(holder), out1);
        (uint256 u0, uint256 u1) = vault1.totalAssets();
        assertEq(t0, out0 + u0 + e.rounding0, "token0: before = paid + remaining + position rounding");
        assertEq(t1, out1 + u1 + e.rounding1, "token1: before = paid + remaining + position rounding");
        assertLe(e.rounding0, 2);
        assertLe(e.rounding1, 1);
        assertFalse(_isOpen(vault1));
        (c0, c1) = _claims(vault1);
        assertEq(sell0 ? c0 : c1, 0);
        assertEq(sell0 ? c1 : c0, 1, "only the seed stays");
        assertEq(_allowance(vault1, sell0), 0);
        assertFalse(_orderActive(0));
        assertEq(vault1.remainingBudgetQuote(), FullMath.mulDiv(budget, supply - shares, supply), "honest fills: no loss");
        if (shares < supply) {
            vm.prank(investor1);
            vault1.exit(supply - shares, investor1, 0, 0);
        }
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        assertEq(coin0.balanceOf(address(vault1)) + coin1.balanceOf(address(vault1)), 0);
    }

    // ----------------------------------------------------- e. partial path

    function test_partialPathSolverTakesRemainderAtProRataFloor() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        uint256 rest = 1 ether - flowSold;
        uint256 floor = FullMath.mulDivRoundingUp(1990e6, rest, 1 ether);
        vm.recordLogs();
        bytes32 batch = clearing.executeSingle(a, resumeSig, _single(1990e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (uint256 n, uint256 flowSell, uint256 flowBuy) = FlowLogs.flowSettled(logs, address(clearing), address(vault1));
        assertEq(n, 1);
        assertEq(flowSell, flowSold);
        assertEq(flowBuy, 500e6);
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        assertTrue(leg.found);
        assertEq(leg.sold, a.sellAmount - flowSold, "sold is what the settlement transaction sold");
        assertEq(leg.sold, leg.matchedSell + leg.residualSell);
        assertEq(leg.residualSell, rest);
        assertEq(leg.residualBuy, floor);
        assertTrue(batch != bytes32(0));
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
    }

    /// @dev Donated sell claims do not change the measured flowSell, which comes from the
    /// hook's allowance, so the pro rata floor applies to the unfilled part as usual.
    function test_donatedSellClaimsCannotSwitchOffTheProRataFloor() public {
        PairClearinghouse.Intent memory a = _open(true, true, 0.1 ether, 199e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, -50e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        assertGt(flowSold, 0);
        _donateClaims(vault1, true, flowSold);
        // the total minimum alone would be met, within every cost cap
        vm.expectRevert(PairClearinghouse.MinimumOutput.selector);
        clearing.executeSingle(a, resumeSig, _single(199e6 - 50e6));
        vm.recordLogs();
        clearing.executeSingle(a, resumeSig, _single(199e6));
        (, uint256 flowSell, uint256 flowBuy) =
            FlowLogs.flowSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(flowSell, flowSold, "the donation does not hide what flow sold");
        assertEq(flowBuy, 50e6);
    }
}

/// @dev Flow lifecycle on the hook-referenced pair.
contract FlowLifecycleSelfReferenceTest is FlowHookBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    /// @dev A FlowIntent on this pair must start after the opening second (Amendment 4.1).
    function _activateBothThenNextSecond() internal {
        _activateBoth();
        _next(1);
    }

    /// @dev An intent whose price band brackets the hook's reference now.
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

    // ------------------------------------------------------- e. star path

    function test_starPathPublicSwapsFillTheLegThenExecuteSingleRerangesWithNoSolverFunds() public {
        _activateBothThenNextSecond();
        PairClearinghouse.Intent memory a = _intentNow(true, true, 1 ether, 1990e6);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        (uint160 sqrtBefore,,,) = core.getSlot0(pool.toId());
        BalanceDelta d1 = _swapExact(false, int256(0.4 ether));
        BalanceDelta d2 = _swapExact(false, int256(0.6 ether));
        (uint160 sqrtAfter,,,) = core.getSlot0(pool.toId());
        assertEq(sqrtAfter, sqrtBefore, "both swaps filled entirely by the order");
        uint256 paid = uint256(int256(-d1.amount1())) + uint256(int256(-d2.amount1()));
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0, "the whole leg sold to public swaps");
        assertEq(c1, paid + 1, "what the public paid, above the seed");
        uint256 epoch = vault1.positionEpoch();
        address solver = address(0x5017);
        vm.recordLogs();
        vm.prank(solver);
        clearing.executeSingle(a, resumeSig, PairClearinghouse.SingleFillPlan(0, 0));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (uint256 n, uint256 flowSell, uint256 flowBuy) = FlowLogs.flowSettled(logs, address(clearing), address(vault1));
        assertEq(n, 1);
        assertEq(flowSell, 1 ether);
        assertEq(flowBuy, paid);
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        assertEq(leg.sold, 0);
        assertEq(leg.residualSell, 0);
        assertEq(leg.residualBuy, 0);
        assertEq(coin0.balanceOf(solver) + coin1.balanceOf(solver), 0, "no solver funds moved");
        VennorTypes.Position memory p = vault1.position();
        assertEq(p.lower, a.lower);
        assertEq(p.upper, a.upper);
        assertGt(p.liquidity, 0);
        assertEq(vault1.positionEpoch(), epoch + 1);
        (bool open,,,,,) = vault1.flow();
        assertFalse(open);
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
    }

    // -------------------------------------------------------- e. pair path

    function test_pairPathCrossesOnlyTheUnfilledRemainderAtTheHookReference() public {
        _activateBothThenNextSecond();
        PairClearinghouse.Intent memory a = _intentNow(true, true, 1 ether, 1990e6);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        _swapExact(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        uint256 flowSold = 1 ether - c0;
        assertGt(flowSold, 0);
        PairClearinghouse.Intent memory b = _intentNow(false, false, 1600e6, 0.79 ether);
        (uint256 price,,) = liquidityHook.read();
        vm.recordLogs();
        clearing.execute(a, b, resumeSig, sign(b, MANAGER_KEY_2), PairClearinghouse.FillPlan(true, 0, 0.049 ether, 0, 0));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 batches;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(clearing) || logs[i].topics[0] != PairClearinghouse.BatchSettled.selector) {
                continue;
            }
            ++batches;
            (uint256 settledAt, uint256 matched0, uint256 matched1,) =
                abi.decode(logs[i].data, (uint256, uint256, uint256, bool));
            assertEq(settledAt, price, "crossed at the hook's reference");
            assertEq(matched0, c0, "only the unfilled remainder crosses");
            assertEq(matched1, FullMath.mulDivRoundingUp(c0, price, 1e18));
        }
        assertEq(batches, 1);
        FlowLogs.Leg memory legA = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        assertEq(legA.sold, c0);
        assertEq(legA.matchedSell, c0);
        assertEq(legA.residualSell, 0);
        (uint256 n, uint256 flowSell,) = FlowLogs.flowSettled(logs, address(clearing), address(vault1));
        assertEq(n, 1);
        assertEq(flowSell, flowSold);
        (n,,) = FlowLogs.flowSettled(logs, address(clearing), address(vault2));
        assertEq(n, 0, "the peer had no flow");
        assertEq(FlowLogs.vaultSettled(logs, address(clearing), address(vault2)).sold, b.sellAmount);
    }

    // ---------------------------------- g. the first fill's cost (Amendment 2.2)

    /// @dev Gas of a public swap the open order fills, sent after the block's first swap has
    /// written the mark (that swap sells token0, the order's own side, so it fills nothing).
    function _fillGas(StrategyVault v) internal returns (uint256 used) {
        _next(1);
        _swapExact(true, -1e6);
        (, uint256 before1) = _claims(v);
        _swapExact(false, -100e6);
        used = vm.lastCallGas().gasTotalUsed;
        (, uint256 after1) = _claims(v);
        assertGt(after1, before1, "the order filled");
    }

    function test_firstFillCostsAsMuchAsALaterFill() public {
        _activateBothThenNextSecond();
        PairClearinghouse.Intent memory a = _intentNow(true, true, 1 ether, 1990e6);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        emit log_named_uint("openFlow gas, which now pays the seed", vm.lastCallGas().gasTotalUsed);
        uint256 first = _fillGas(vault1);
        uint256 later = _fillGas(vault1);
        emit log_named_uint("first fill of the flow, swap gas", first);
        emit log_named_uint("later fill of the flow, swap gas", later);
        emit log_named_int("first minus later", int256(first) - int256(later));
        // Measured before the seed: 162,931 against 145,831; the first fill paid to create the claim slot.
        assertEq(first, later, "the seeded slot spares the first fill the cost of creating it");
    }

    // -------------------------------------------------------------- f. fuzz

    /// @dev Real openFlow, a random sequence of public swaps through the real hook in both
    /// directions, exact in and exact out, across blocks, then closeFlow.
    function testFuzz_flowLossZeroAndAccountingMatchesHookFills(
        bool sell0,
        bool second,
        uint256 sizeSeed,
        uint256[8] memory steps
    ) public {
        _activateBothThenNextSecond();
        StrategyVault v = second ? vault2 : vault1;
        (uint256 price,,) = liquidityHook.read();
        uint256 amount = sell0 ? bound(sizeSeed, 0.05 ether, 2 ether) : bound(sizeSeed, 100e6, 4000e6);
        uint256 minBuy = sell0 ? FullMath.mulDiv(amount, price, 1e18) * 9 / 10 : FullMath.mulDiv(amount, 1e18, price) * 9 / 10;
        PairClearinghouse.Intent memory a = _intentNow(!second, sell0, amount, minBuy);
        clearing.openFlow(a, signFlow(a, second ? MANAGER_KEY_2 : MANAGER_KEY_1));
        uint256 budget = v.remainingBudgetQuote();
        uint256 epoch = v.positionEpoch();
        uint256 sumSold;
        uint256 sumBought;
        for (uint256 i; i < steps.length; ++i) {
            uint256 s = steps[i];
            // the first swap takes the order's side at the block's opening price
            bool zeroForOne = i == 0 ? !sell0 : s & 1 == 1;
            bool exactIn = (s >> 1) & 1 == 1;
            uint256 size = zeroForOne == exactIn ? bound(s >> 8, 1e12, 1 ether) : bound(s >> 8, 1e6, 2000e6);
            if (i != 0 && (s >> 2) & 1 == 1) _next(bound(s >> 128, 1, 60));
            (uint256 b0, uint256 b1) = _claims(v);
            vm.recordLogs();
            try this.trySwap(zeroForOne, exactIn ? -int256(size) : int256(size)) {
                (uint256 sold, uint256 bought) =
                    FlowLogs.orderFills(vm.getRecordedLogs(), address(liquidityHook), address(v));
                (uint256 e0, uint256 e1) = _claims(v);
                assertEq(sell0 ? b0 - e0 : b1 - e1, sold, "claims sold match OrderFilled");
                assertEq(sell0 ? e1 - b1 : e0 - b0, bought, "claims bought match OrderFilled");
                sumSold += sold;
                sumBought += bought;
            } catch {
                vm.getRecordedLogs();
            }
        }
        assertGt(sumSold, 0, "the real hook filled");
        (,,, uint256 sellStart,,) = v.flow();
        (uint256 c0, uint256 c1) = _claims(v);
        uint256 unsold = sell0 ? c0 : c1;
        vm.recordLogs();
        vm.prank(vm.addr(second ? MANAGER_KEY_2 : MANAGER_KEY_1));
        v.closeFlow();
        (bytes32 id, uint256 sold, uint256 bought, uint256 loss) = FlowLogs.flowClosed(vm.getRecordedLogs(), address(v));
        assertEq(id, clearing.hashFlowIntent(a));
        assertEq(loss, 0, "honest fills never produce a flow loss");
        assertEq(sold + unsold, sellStart);
        assertEq(sold, sumSold);
        assertEq(bought, sumBought, "bought equals the sum of OrderFilled");
        assertEq(v.remainingBudgetQuote(), budget);
        assertEq(v.positionEpoch(), epoch + 1);
    }
}

/// @dev Amendment 2.2: the first flow buying a token seeds one claim of it, paid from the wallet and never
/// redeemed. Vault1 holds its whole position in token0 (its range sits above the spot) and all its token1
/// in the wallet, so a flow selling token0 moves the token1 wallet by the seed alone; vault2 keeps the
/// usual range, so the pool has liquidity at the spot and the hook's mark stays fresh. Vault1's mandate
/// drops the idle and base-value bounds so it may sell all of one token.
contract FlowSeedTest is NativeFixture {
    PoolSwapTest internal router;

    function _mandate(bool first) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        if (!first) return m;
        m.initialLower = center + 60;
        m.initialUpper = center + 1260;
        m.maxIdleBps = 10_000;
        m.minBaseValueBps = 0;
        m.maxBaseValueBps = 10_000;
    }

    function setUp() public override {
        super.setUp();
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        (, uint256 t1) = vault1.totalAssets();
        assertEq(t1, coin1.balanceOf(address(vault1)), "the position holds no token1");
    }

    function _swap(bool zeroForOne, int256 amount) internal returns (BalanceDelta) {
        return router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _claims() internal view returns (uint256 c0, uint256 c1) {
        c0 = core.balanceOf(address(vault1), uint160(address(coin0)));
        c1 = core.balanceOf(address(vault1), uint160(address(coin1)));
    }

    function _open(bool sell0, uint256 amount, uint256 nonce) internal returns (PairClearinghouse.Intent memory a) {
        a = intent(true, sell0, amount, sell0 ? amount * QUOTE / 1e18 * 99 / 100 : amount * 1e18 / QUOTE * 99 / 100);
        a.nonce = nonce;
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
    }

    function _close() internal returns (uint256 sold, uint256 bought) {
        vm.recordLogs();
        vm.prank(curatorAddress(true));
        vault1.closeFlow();
        (, sold, bought,) = FlowLogs.flowClosed(vm.getRecordedLogs(), address(vault1));
    }

    /// @dev A flow sells all but `keep` of vault1's token1 to one public swap and closes.
    function _sellToken1Down(uint256 keep) internal {
        uint256 amount = coin1.balanceOf(address(vault1)) - keep;
        _open(false, amount, 1);
        _swap(true, int256(amount));
        (, uint256 c1) = _claims();
        assertEq(c1, 0, "the order sold all of it");
        _close();
        assertEq(coin1.balanceOf(address(vault1)), keep);
        assertEq(core.balanceOf(address(vault1), uint160(address(coin1))), 0, "no token1 claim yet");
    }

    function test_firstFlowSellingToken0SeedsOneToken1ClaimFromTheWallet() public {
        uint256 wallet1 = coin1.balanceOf(address(vault1));
        (, uint256 t1) = vault1.totalAssets();
        PairClearinghouse.Intent memory a = _open(true, 1 ether, 1);
        (uint256 c0, uint256 c1) = _claims();
        assertEq(c0, 1 ether);
        assertEq(c1, 1, "one token1 claim seeded");
        assertEq(coin1.balanceOf(address(vault1)), wallet1 - 1, "paid from the wallet");
        (, uint256 u1) = vault1.totalAssets();
        assertEq(u1, t1 - 1, "totalAssets does not count the seed");
        BalanceDelta d = _swap(false, -500e6);
        assertEq(d.amount1(), -500e6);
        (, c1) = _claims();
        assertEq(c1, 500e6 + 1);
        (, u1) = vault1.totalAssets();
        assertEq(u1, wallet1 - 1 + 500e6, "totalAssets counts what was bought, not the seed");
        vm.recordLogs();
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(2000e6, 0));
        (uint256 resumed,, uint256 flowBuy) = FlowLogs.flowSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(resumed, 1);
        assertEq(flowBuy, 500e6, "sessionFlow's bought leaves out the seed");
        (c0, c1) = _claims();
        assertEq(c0, 0);
        assertEq(c1, 1, "the seed is never redeemed");
    }

    function test_laterFlowSellingToken1SeedsOneToken0ClaimAndNeitherSeedRepeats() public {
        _open(true, 1 ether, 1);
        _close();
        (uint256 c0, uint256 c1) = _claims();
        assertEq(c0, 0);
        assertEq(c1, 1, "the token1 seed outlives its flow");

        _open(false, 1000e6, 2);
        (c0, c1) = _claims();
        assertEq(c0, 1, "one token0 claim seeded");
        assertEq(c1, 1000e6 + 1, "the escrow sits above the token1 seed");
        assertEq(core.allowance(address(vault1), address(liquidityHook), uint160(address(coin1))), 1000e6);
        BalanceDelta d = _swap(true, int256(400e6));
        assertEq(d.amount1(), int128(400e6));
        uint256 paid = uint256(int256(-d.amount0()));
        (c0, c1) = _claims();
        assertEq(c0, paid + 1);
        assertEq(c1, 600e6 + 1);
        (, uint256 u1) = vault1.totalAssets();
        assertEq(u1, coin1.balanceOf(address(vault1)) + 600e6, "totalAssets counts the unsold escrow, not the seed");
        (uint256 sold, uint256 bought) = _close();
        assertEq(sold, 400e6);
        assertEq(bought, paid, "FlowClosed.bought leaves out the seed");
        (c0, c1) = _claims();
        assertEq(c0, 1);
        assertEq(c1, 1);

        uint256 wallet1 = coin1.balanceOf(address(vault1));
        _open(true, 1 ether, 3);
        (c0, c1) = _claims();
        assertEq(c0, 1 ether + 1);
        assertEq(c1, 1, "no second token1 seed");
        assertEq(coin1.balanceOf(address(vault1)), wallet1, "the wallet pays nothing the second time");
        _close();
        _open(false, 1000e6, 4);
        (c0, c1) = _claims();
        assertEq(c0, 1, "no second token0 seed");
        assertEq(c1, 1000e6 + 1);
    }

    function test_seedIsSkippedWhenTheWalletHoldsNoneOfTheBuyToken() public {
        _sellToken1Down(0);
        _open(true, 1 ether, 2);
        (uint256 c0, uint256 c1) = _claims();
        assertEq(c0, 1 ether + 1, "the escrow, above the token0 seed from the first flow");
        assertEq(c1, 0, "nothing to seed with, so no seed");
        assertEq(coin1.balanceOf(address(vault1)), 0);
        _swap(false, -500e6);
        (, c1) = _claims();
        assertEq(c1, 500e6, "the order still fills");
        (, uint256 bought) = _close();
        assertEq(bought, 500e6);
        assertEq(coin1.balanceOf(address(vault1)), 500e6);
    }

    function test_oneAtomInTheWalletIsEnoughToSeed() public {
        _sellToken1Down(1);
        _open(true, 1 ether, 2);
        (, uint256 c1) = _claims();
        assertEq(c1, 1, "the last atom seeds the claim");
        assertEq(coin1.balanceOf(address(vault1)), 0);
    }
}
