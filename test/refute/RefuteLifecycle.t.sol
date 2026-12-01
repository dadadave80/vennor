// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {CallbackTestToken} from "test/Reentrancy.t.sol";
import {ContractCuratorWallet} from "test/ContractCurator.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {SafeCast} from "v4-core/src/libraries/SafeCast.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

/// @dev Shared helpers on the external-oracle fixture: a swap router, claim minting by a
/// third party, and the flow getters.
abstract contract RefuteBase is NativeFixture, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    address internal trader = address(0x7777);
    address internal stranger = address(0xBEEF);
    address internal holder = address(0x3333);

    function setUp() public virtual override {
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
        return PairClearinghouse.SingleFillPlan({residualBuy: residualBuy, feeQuote: 0});
    }

    /// @dev Any address can mint ERC-6909 claims to any other address by paying the
    /// PoolManager; one mint is limited to below 2^127 by PoolManager's own cast.
    function unlockCallback(bytes calldata data) external virtual returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    function _mintClaims(address to, Currency currency, uint256 amount) internal {
        NativeTestToken(Currency.unwrap(currency)).mint(address(this), amount);
        core.unlock(abi.encode(to, currency, amount));
    }
}

/// @dev Findings and held attacks on the flow lifecycle, external-oracle pair.
contract RefuteLifecycleTest is RefuteBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    // ------------------------------------------------------------ findings

    /// @dev F1, fixed. A third party mints claims of both tokens to a vault while its flow is
    /// open, until it holds 2^127 of each. Before the fix every sweep burned the whole balance in
    /// one PoolManager.burn, whose int128 cast reverted, so exit, closeFlow and settlement were
    /// locked for good. The sweep now redeems only the flow's own claims, each below 2^127: every
    /// exit size, the curator's close and a stranger's close a year later all work.
    function test_F1_claimDonationOf2pow127NoLongerLocksExits() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        uint256 threshold = uint256(1) << 127;
        (uint256 c0, uint256 c1) = _claims(vault1);
        _mintClaims(address(vault1), pool.currency0, threshold - 1 - c0);
        _mintClaims(address(vault1), pool.currency0, 1);
        _mintClaims(address(vault1), pool.currency1, threshold - 1 - c1);
        _mintClaims(address(vault1), pool.currency1, 1);
        (c0, c1) = _claims(vault1);
        assertEq(c0, threshold);
        assertEq(c1, threshold);
        uint256 supply = vault1.totalSupply();
        assertEq(vault1.balanceOf(investor1), supply);
        uint256 epoch = vault1.positionEpoch();
        uint256 snap = vm.snapshotState();

        // the whole cohort leaves with its principal; only the donation no burn can take stays
        vm.prank(investor1);
        (uint256 out0, uint256 out1) = vault1.exit(supply, investor1, 0, 0);
        assertFalse(_isOpen(vault1));
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        assertGt(out0, 18 ether);
        assertGt(out1, 35_000e6);
        (c0, c1) = _claims(vault1);
        assertEq(c0, threshold - (1 ether - flowSold), "the sell-side donation is not redeemed");
        assertEq(c1, 1, "the buy side is redeemed up to the largest single burn");
        emit log_named_uint("token0 atoms paid by the full exit", out0);
        emit log_named_uint("token1 atoms paid by the full exit", out1);

        // partial and dust exits also sweep and pay
        vm.revertToState(snap);
        vm.prank(investor1);
        vault1.exit(supply / 2, investor1, 0, 0);
        assertFalse(_isOpen(vault1));
        vm.revertToState(snap);
        vm.prank(investor1);
        vault1.exit(1, investor1, 0, 0);
        assertFalse(_isOpen(vault1));

        // the curator's close works and reports what the hook sold
        vm.revertToState(snap);
        vm.recordLogs();
        vm.prank(_curator(true));
        vault1.closeFlow();
        (, uint256 sold,,) = FlowLogs.flowClosed(vm.getRecordedLogs(), address(vault1));
        assertEq(sold, flowSold);
        assertEq(vault1.positionEpoch(), epoch + 1);
        assertFalse(_isOpen(vault1));

        // the resume sweeps too; the redeemed gift then fails the mandate's inventory bounds
        vm.revertToState(snap);
        vm.expectRevert(StrategyVault.InventoryLimitExceeded.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6));

        // a year after the flow deadline and the mandate expiry, a stranger closes and the cohort exits
        vm.revertToState(snap);
        vm.warp(policy.expiry + 365 days);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(stranger);
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
        vm.prank(investor1);
        vault1.exit(supply, investor1, 0, 0);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
    }

    /// @dev F2, fixed. With no flow open, a third party mints claims of both tokens to the
    /// vault, the token1 side worth ten times the vault. Before the fix openFlow counted every
    /// claim as idle once it marked the flow open, so 18,000 USDC of claims blocked every flow
    /// for good. Now only the flow's own claims count: flows of either side open, close and open
    /// again, and the donation is neither counted in totalAssets nor redeemed.
    function test_F2_claimDonationWithNoFlowNoLongerBlocksFlows() public {
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        PairClearinghouse.Intent memory small0 = intent(true, true, 0.001 ether, 1.99e6);
        PairClearinghouse.Intent memory small1 = intent(true, false, 2e6, 0.00099 ether);
        small1.nonce = 2;
        bytes memory sig0 = signFlow(small0, MANAGER_KEY_1);
        bytes memory sig1 = signFlow(small1, MANAGER_KEY_1);

        uint256 donation0 = 400 ether;
        uint256 donation1 = 800_000e6;
        _mintClaims(address(vault1), pool.currency0, donation0);
        _mintClaims(address(vault1), pool.currency1, donation1);
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        assertEq(a0, t0);
        assertEq(a1, t1, "totalAssets ignores the donation");

        clearing.openFlow(small0, sig0);
        assertTrue(_isOpen(vault1), "a flow selling token0 opens");
        (a0, a1) = vault1.totalAssets();
        assertApproxEqAbs(a0, t0, 4, "the donation is not counted while a flow is open (position rounding only)");
        assertApproxEqAbs(a1, t1, 4);
        vm.prank(_curator(true));
        vault1.closeFlow();
        clearing.openFlow(small1, sig1);
        assertTrue(_isOpen(vault1), "a flow selling token1, the donated token, opens");
        vm.prank(_curator(true));
        vault1.closeFlow();
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, donation0, "the close redeems only the flow's claims");
        assertEq(c1, donation1);

        // atomic settlement still runs
        PairClearinghouse.Intent memory x = intent(true, true, 1 ether, 1990e6);
        x.nonce = 3;
        clearing.executeSingle(x, sign(x, MANAGER_KEY_1), _single(1995e6));

        // later, and after half the shares leave, a flow still opens
        _next(6 days);
        uint256 supply = vault1.totalSupply();
        vm.prank(investor1);
        vault1.exit(supply / 2, investor1, 0, 0);
        PairClearinghouse.Intent memory later = intent(true, true, 0.001 ether, 1.99e6);
        later.nonce = 4;
        clearing.openFlow(later, signFlow(later, MANAGER_KEY_1));
        assertTrue(_isOpen(vault1));

        // the last exit closes the flow and the vault; the donation stays with the PoolManager
        uint256 rest = vault1.totalSupply();
        vm.prank(investor1);
        vault1.exit(rest, investor1, 0, 0);
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
        (c0, c1) = _claims(vault1);
        assertEq(c0, donation0);
        assertEq(c1, donation1);
    }

    /// @dev F2 at the same size, but with the buy-token claims minted while the flow is open.
    /// The vault cannot tell them from fills: they count as bought and are redeemed into the
    /// wallet, so the gift becomes vault assets. Nothing is blocked: the resume and the close
    /// both work, the close reports nothing sold and keeps the epoch, and the next flow opens.
    function test_F2_midFlowBuyClaimDonationCountsAsBoughtAndFlowsContinue() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        uint256 donation = 18_000e6;
        _mintClaims(address(vault1), pool.currency1, donation);
        uint256 epoch = vault1.positionEpoch();
        uint256 wallet1 = coin1.balanceOf(address(vault1));
        uint256 snap = vm.snapshotState();

        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1), "the resume settles");
        vm.revertToState(snap);

        vm.recordLogs();
        vm.prank(_curator(true));
        vault1.closeFlow();
        (, uint256 sold, uint256 bought,) = FlowLogs.flowClosed(vm.getRecordedLogs(), address(vault1));
        assertEq(sold, 0);
        assertEq(bought, donation, "the gift reads as bought");
        assertEq(vault1.positionEpoch(), epoch, "nothing filled, so the epoch stays");
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 0);
        assertEq(c1, 1, "only the seed stays");
        assertEq(coin1.balanceOf(address(vault1)), wallet1 + donation, "the gift is redeemed into the wallet");

        PairClearinghouse.Intent memory b = intent(true, true, 0.001 ether, 1.99e6);
        b.nonce = 2;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        assertTrue(_isOpen(vault1), "the next flow opens");
    }

    /// @dev F1 with the 2^127 donation on the sell side only: the solver's resume settles the
    /// unfilled part, and the donated claims stay with the PoolManager.
    function test_F1_sellSideDonationOf2pow127StillLetsTheSolverResume() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        uint256 flowSold = uint256(int256(_swap(false, -500e6).amount0()));
        (uint256 c0,) = _claims(vault1);
        uint256 donation = (uint256(1) << 127) - c0;
        _mintClaims(address(vault1), pool.currency0, donation - 1);
        _mintClaims(address(vault1), pool.currency0, 1);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1));
        (c0,) = _claims(vault1);
        assertEq(c0, donation, "only the flow's unsold claims were redeemed");
    }

    /// @dev F3, fixed (Amendment 2.4). A solver prices the leg from the state it simulated
    /// (nothing filled yet: the whole 1 ether at the signed 1990e6). An ordinary public swap fills
    /// most of the order first in the same block. The solver's unchanged transaction still
    /// succeeds, and the quote, which covers the whole unmatched leg, is scaled to what flow left:
    /// the solver pays its own rate on what it receives instead of 1990 USDC for 0.05 ETH.
    function test_F3_fixed_publicFillBeforeResumeScalesWhatTheSolverPays() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        PairClearinghouse.SingleFillPlan memory plan = _single(1990e6);

        BalanceDelta d = _swap(false, -1900e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        assertGt(flowSold, 0.9 ether);

        uint256 solver0 = coin0.balanceOf(address(this));
        uint256 solver1 = coin1.balanceOf(address(this));
        vm.recordLogs();
        clearing.executeSingle(a, resumeSig, plan);
        uint256 received0 = coin0.balanceOf(address(this)) - solver0;
        uint256 paid1 = solver1 - coin1.balanceOf(address(this));
        assertEq(received0, 1 ether - flowSold);
        assertEq(paid1, FullMath.mulDivRoundingUp(1990e6, received0, 1 ether), "the quote scaled to what flow left");
        assertEq(FlowLogs.vaultSettled(vm.getRecordedLogs(), address(clearing), address(vault1)).residualBuy, paid1);
        uint256 worth = FullMath.mulDiv(received0, QUOTE, 1e18);
        emit log_named_uint("token0 atoms the solver received", received0);
        emit log_named_uint("token1 atoms the solver paid", paid1);
        emit log_named_uint("value received at the reference, token1 atoms", worth);
        assertLe(paid1, worth, "the solver pays no more than what it received is worth at the reference");
    }

    /// @dev F4, accepted behaviour (spec: openFlow leaves epoch, lastRebalanceAt and budget
    /// untouched, and close bumps only the epoch). The rebalance interval does not bound flow
    /// trading: flows neither read nor write lastRebalanceAt beyond the opening check, so a
    /// curator can open, fill and close flow after flow inside one second, each under a fresh
    /// FlowIntent signature, then still run an atomic settlement.
    function test_F4_accepted_flowsAreNotBoundByTheRebalanceInterval() public {
        uint64 last = vault1.lastRebalanceAt();
        uint256 t = vm.getBlockTimestamp();
        assertGe(t, uint256(last) + policy.minRebalanceInterval);
        (uint256 start0,) = vault1.totalAssets();
        uint256 nonce = 1;
        for (uint256 i; i < 3; ++i) {
            PairClearinghouse.Intent memory x = intent(true, true, 1 ether, 1990e6);
            x.nonce = nonce++;
            clearing.openFlow(x, signFlow(x, MANAGER_KEY_1));
            _swap(false, 1 ether);
            (uint256 c0,) = _claims(vault1);
            assertEq(c0, 0, "fully filled");
            vm.prank(_curator(true));
            vault1.closeFlow();
        }
        PairClearinghouse.Intent memory y = intent(true, true, 1 ether, 1990e6);
        y.nonce = nonce++;
        clearing.executeSingle(y, sign(y, MANAGER_KEY_1), _single(1995e6));
        assertEq(vm.getBlockTimestamp(), t, "all in one second");
        (uint256 end0,) = vault1.totalAssets();
        assertGe(start0 - end0, 4 ether - 10, "four signed sales in one second");
        // two atomic settlements in that second are refused
        PairClearinghouse.Intent memory z = intent(true, true, 1 ether, 1990e6);
        z.nonce = nonce;
        bytes memory sigZ = sign(z, MANAGER_KEY_1);
        vm.expectRevert(StrategyVault.TooSoon.selector);
        clearing.executeSingle(z, sigZ, _single(1995e6));
    }

    // ---------------------------------------------------------------- held

    /// @dev A FlowIntent signature binds one vault, one clearinghouse and one chain.
    function test_held_flowSignatureCannotCrossVaultsDomainsOrChains() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        // the same members pointed at the other vault
        PairClearinghouse.Intent memory moved = intent(true, true, 1 ether, 1990e6);
        moved.vault = address(vault2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(moved, sig);
        // another clearinghouse's domain
        PairClearinghouse other = new PairClearinghouse(core, address(this));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MANAGER_KEY_1, other.hashFlowIntent(a));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, abi.encodePacked(r, s, v));
        // another chain
        uint256 snap = vm.snapshotState();
        vm.chainId(block.chainid + 1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, sig);
        vm.revertToState(snap);
        // an Intent signature never rests, a FlowIntent signature never settles atomically
        bytes memory atomicSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, atomicSig);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, sig, _single(1995e6));
        clearing.openFlow(a, sig);
        assertTrue(_isOpen(vault1));
    }

    /// @dev A nonce opens or settles once, across openFlow, execute and executeSingle.
    function test_held_nonceAndResumeAreSingleUseAcrossAllRoutes() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        bytes memory atomicSig = sign(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        uint256 floor = FullMath.mulDivRoundingUp(1990e6, c0, 1 ether);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, resumeSig, _single(floor));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, atomicSig, _single(floor));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, flowSig);
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        bytes memory sigB = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, resumeSig, sigB, crossedFill());
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(a, b, atomicSig, sigB, crossedFill());
    }

    /// @dev Settlement is refused after the intent deadline and after mandate expiry; only
    /// closeFlow remains, and anyone may call it then.
    function test_held_noSettlementAfterDeadlineOrExpiry() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        a.deadline = uint64(policy.expiry + 1 days);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        (,, uint64 deadline,,,) = vault1.flow();
        assertEq(deadline, policy.expiry);
        _swap(false, -500e6);
        vm.warp(policy.expiry + 1);
        vm.roll(vm.getBlockNumber() + 1);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        vm.expectRevert(StrategyVault.MandateExpired.selector);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        (uint256 before0,) = _claims(vault1);
        _swap(false, -500e6);
        (uint256 after0,) = _claims(vault1);
        assertEq(after0, before0, "no fill after expiry");
        vm.prank(stranger);
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
        bytes memory atomicSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, atomicSig, _single(1990e6));
    }

    /// @dev With no flow ever opened, stray claims on a vault change nothing: settlement
    /// emits byte-identical VaultSettled data, no flow event, and leaves the claims alone.
    function test_held_noFlowSettlementIgnoresStrayClaims() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        uint256 snap = vm.snapshotState();
        vm.recordLogs();
        clearing.executeSingle(a, sig, _single(1995e6));
        bytes memory plain = _vaultSettledData(vm.getRecordedLogs());
        (uint256 plain0, uint256 plain1) = vault1.totalAssets();
        vm.revertToState(snap);

        _mintClaims(address(vault1), pool.currency0, 3 ether);
        _mintClaims(address(vault1), pool.currency1, 5000e6);
        vm.recordLogs();
        clearing.executeSingle(a, sig, _single(1995e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(keccak256(_vaultSettledData(logs)), keccak256(plain), "same VaultSettled data");
        assertEq(FlowLogs.countTopic(logs, address(clearing), PairClearinghouse.FlowSettled.selector), 0);
        assertEq(FlowLogs.countTopic(logs, address(vault1), StrategyVault.FlowClosed.selector), 0);
        (uint256 t0, uint256 t1) = vault1.totalAssets();
        assertEq(t0, plain0);
        assertEq(t1, plain1);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 3 ether);
        assertEq(c1, 5000e6);
    }

    function _vaultSettledData(Vm.Log[] memory logs) internal view returns (bytes memory data) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(clearing) && logs[i].topics[0] == PairClearinghouse.VaultSettled.selector) {
                data = logs[i].data;
            }
        }
    }

    /// @dev F5, fixed. The spec bumps positionEpoch on close "if anything filled". Before the
    /// fix, a donor who returned what flow sold as sell claims made the sweep read sold = 0, so
    /// the epoch stayed and a sibling intent of the same epoch settled after the flow. Sold now
    /// comes from the hook's allowance, which a donation cannot move: FlowClosed reports what the
    /// hook sold, the epoch moves, the sibling is stale, and the donated claims stay unredeemed.
    function test_F5_donatedSellClaimsNoLongerMaskTheClose() public {
        (uint256 start0,) = vault1.totalAssets();
        PairClearinghouse.Intent memory y = intent(true, true, 1 ether, 1990e6);
        y.nonce = 2;
        bytes memory sigY = sign(y, MANAGER_KEY_1);
        _open(true, true, 1 ether, 1990e6);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        assertGt(flowSold, 0.2 ether);
        _mintClaims(address(vault1), pool.currency0, flowSold);
        uint256 epoch = vault1.positionEpoch();
        vm.recordLogs();
        vm.prank(_curator(true));
        vault1.closeFlow();
        (uint256 reportedSold, uint256 reportedBought) = _flowClosed(vm.getRecordedLogs());
        assertEq(reportedSold, flowSold, "the close reports what the hook sold");
        assertEq(reportedBought, 500e6);
        assertEq(vault1.positionEpoch(), epoch + 1, "the epoch moves because the flow filled");
        vm.expectRevert(StrategyVault.StaleEpoch.selector);
        clearing.executeSingle(y, sigY, _single(1995e6));
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, flowSold, "the donated sell claims are not redeemed");
        assertEq(c1, 1, "the seed");
        (uint256 end0,) = vault1.totalAssets();
        assertApproxEqAbs(start0 - end0, flowSold, 4, "token0 moved by what the hook sold (position rounding only)");
    }

    /// @dev F5 regression across pauses: a pause withdraws the hook's allowance and keeps it as
    /// the unsold escrow, so pause, unpause and a second pause (which withdraws nothing) still
    /// leave the close measuring what the hook sold, with donated sell claims left unredeemed.
    function test_F5_pausedFlowStillMeasuresWhatTheHookSold() public {
        _open(true, true, 1 ether, 1990e6);
        BalanceDelta d = _swap(false, -500e6);
        uint256 flowSold = uint256(int256(d.amount0()));
        vm.startPrank(_curator(true));
        vault1.setManagementPaused(true);
        vault1.setManagementPaused(false);
        vault1.setManagementPaused(true);
        vm.stopPrank();
        assertEq(_allowance(vault1, true), 0);
        _mintClaims(address(vault1), pool.currency0, 3 ether);
        (uint256 t0,) = vault1.totalAssets();
        uint256 epoch = vault1.positionEpoch();
        vm.recordLogs();
        vm.prank(_curator(true));
        vault1.closeFlow();
        (uint256 reportedSold, uint256 reportedBought) = _flowClosed(vm.getRecordedLogs());
        assertEq(reportedSold, flowSold);
        assertEq(reportedBought, 500e6);
        assertEq(vault1.positionEpoch(), epoch + 1);
        (uint256 c0, uint256 c1) = _claims(vault1);
        assertEq(c0, 3 ether, "only the unsold escrow was redeemed");
        assertEq(c1, 1, "the seed");
        (uint256 u0,) = vault1.totalAssets();
        assertEq(u0, t0, "closing moves the counted claims into the wallet one for one");
    }

    function _flowClosed(Vm.Log[] memory logs) internal view returns (uint256 sold, uint256 bought) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault1) && logs[i].topics[0] == StrategyVault.FlowClosed.selector) {
                (sold, bought,) = abi.decode(logs[i].data, (uint256, uint256, uint256));
            }
        }
    }

    // ----------------------------------------------- exit in every flow state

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

    function _sellClaims() internal view returns (uint256 c0) {
        (c0,) = _claims(vault1);
    }

    struct Expected {
        uint256 out0;
        uint256 out1;
    }

    /// @dev Independent of the vault: wallet, uncollected fees and both claim balances
    /// pro rata, plus what the pool pays for the exiting share of liquidity.
    function _expectedExit(StrategyVault v, uint256 shares, uint256 supply) internal view returns (Expected memory e) {
        (uint256 t0, uint256 t1) = v.totalAssets();
        (uint256 c0, uint256 c1) = _claims(v);
        (bool open, bool sell0,,,,) = v.flow();
        // the buy-side seed of the vault's one flow is neither counted nor paid out
        if (!open) (c0, c1) = (0, 0);
        else if (sell0) c1 -= 1;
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
        e.out0 = r0 + FullMath.mulDiv(w0 + fees0 + c0, shares, supply);
        e.out1 = r1 + FullMath.mulDiv(w1 + fees1 + c1, shares, supply);
    }

    /// @dev States: 0 unfilled, 1 partly filled, 2 fully filled, 3 paused then unpaused
    /// with the order dropped by the hook, 4 past the flow deadline with the order dropped,
    /// 5 fully filled then mandate expired with a dead oracle, 6 fully filled then a second
    /// fill attempt that finds the allowance spent, 7 partly filled then paused and left
    /// paused. Either sell side.
    function testFuzz_held_exitPaysExactShareInEveryFlowState(uint256 sharesSeed, uint8 state, bool sell0) public {
        state %= 8;
        PairClearinghouse.Intent memory a =
            sell0 ? _open(true, true, 1 ether, 1990e6) : _open(true, false, 2000e6, 0.99 ether);
        if (state == 1) {
            sell0 ? _swap(false, -500e6) : _swap(true, -0.1 ether);
        } else if (state == 2 || state == 5 || state == 6) {
            sell0 ? _swap(false, -2200e6) : _swap(true, -1.2 ether);
            (uint256 c0, uint256 c1) = _claims(vault1);
            assertEq(sell0 ? c0 : c1, 0, "fully filled");
            if (state == 6) sell0 ? _swap(false, -100e6) : _swap(true, -0.05 ether);
            if (state == 5) {
                vm.warp(policy.expiry + 1);
                refFeed.set(0, 0, 0);
            }
        } else if (state == 3) {
            vm.prank(_curator(true));
            vault1.setManagementPaused(true);
            vm.prank(_curator(true));
            vault1.setManagementPaused(false);
            sell0 ? _swap(false, -100e6) : _swap(true, -0.05 ether);
            assertFalse(_orderActive(0), "the hook dropped the disarmed order");
        } else if (state == 4) {
            _next(a.deadline + 1 - vm.getBlockTimestamp());
            sell0 ? _swap(false, -100e6) : _swap(true, -0.05 ether);
            assertFalse(_orderActive(0), "the hook dropped the expired order");
        } else if (state == 7) {
            sell0 ? _swap(false, -500e6) : _swap(true, -0.1 ether);
            vm.prank(_curator(true));
            vault1.setManagementPaused(true);
            assertEq(_allowance(vault1, sell0), 0);
        }
        assertTrue(_isOpen(vault1));
        uint256 supply = vault1.totalSupply();
        uint256 shares = bound(sharesSeed, 1, supply);
        vm.prank(investor1);
        vault1.transfer(holder, shares);
        Expected memory e = _expectedExit(vault1, shares, supply);
        if (e.out0 == 0 && e.out1 == 0) {
            vm.prank(investor1);
            vault1.transfer(holder, supply - shares);
            shares = supply;
            e = _expectedExit(vault1, shares, supply);
        }
        uint256 budget = vault1.remainingBudgetQuote();
        assertEq(vault1.managementPaused(), state == 7);
        vm.prank(holder);
        (uint256 out0, uint256 out1) = vault1.exit(shares, holder, 0, 0);
        assertEq(out0, e.out0, "token0: exact share");
        assertEq(out1, e.out1, "token1: exact share");
        assertFalse(_isOpen(vault1));
        (uint256 k0, uint256 k1) = _claims(vault1);
        assertEq(sell0 ? k0 : k1, 0);
        assertEq(sell0 ? k1 : k0, 1, "only the seed stays");
        assertEq(_allowance(vault1, sell0), 0);
        assertFalse(_orderActive(0));
        assertEq(vault1.remainingBudgetQuote(), FullMath.mulDiv(budget, supply - shares, supply));
        if (shares < supply) {
            vm.prank(investor1);
            vault1.exit(supply - shares, investor1, 0, 0);
        }
        assertEq(uint8(vault1.phase()), uint8(VennorTypes.Phase.Closed));
    }

    /// @dev The paused state on both sides, pinned rather than left to the fuzzer.
    function test_held_exitWhilePausedPaysExactShare() public {
        uint256 snap = vm.snapshotState();
        testFuzz_held_exitPaysExactShareInEveryFlowState(0.3 ether, 7, true);
        vm.revertToState(snap);
        testFuzz_held_exitPaysExactShareInEveryFlowState(0.3 ether, 7, false);
    }

    /// @dev Stated limit, reproduced: a holder of one share closes every flow the curator
    /// opens, spending the curator's nonce each time, for gas and a 1-share exit.
    function test_held_statedLimitOneShareExitClosesEveryFlow() public {
        vm.prank(investor1);
        vault1.transfer(stranger, 3);
        for (uint256 n = 1; n <= 3; ++n) {
            PairClearinghouse.Intent memory x = intent(true, true, 1 ether, 1990e6);
            x.nonce = n;
            clearing.openFlow(x, signFlow(x, MANAGER_KEY_1));
            bytes memory resumeSig = sign(x, MANAGER_KEY_1);
            vm.prank(stranger);
            (uint256 out0, uint256 out1) = vault1.exit(1, stranger, 0, 0);
            assertLe(out0, 100);
            assertLe(out1, 1);
            assertFalse(_isOpen(vault1));
            assertTrue(clearing.nonceUsed(address(vault1), n));
            vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
            clearing.executeSingle(x, resumeSig, _single(1990e6));
        }
    }
}

/// @dev Token callbacks during the new sweep and open paths cannot reach a vault entry
/// point or settle the flow being swept.
contract RefuteReentrancyTest is RefuteBase {
    function makeToken() internal override returns (NativeTestToken) {
        return new CallbackTestToken();
    }

    bytes4 internal constant REENTRANT = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    function test_held_callbackDuringExitSweepCannotOpenAFlow() public {
        _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = intent(true, true, 0.5 ether, 990e6);
        b.nonce = 2;
        CallbackTestToken token = CallbackTestToken(address(coin0));
        token.arm(address(clearing), abi.encodeCall(PairClearinghouse.openFlow, (b, signFlow(b, MANAGER_KEY_1))));
        vm.prank(investor1);
        vault1.exit(0.25 ether, investor1, 0, 0);
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(bytes4(token.callbackResult()), REENTRANT);
        assertFalse(clearing.nonceUsed(address(vault1), 2));
        assertFalse(_isOpen(vault1));
    }

    function test_held_callbackDuringCloseSweepCannotSettleTheSweptFlow() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        CallbackTestToken token = CallbackTestToken(address(coin0));
        token.arm(address(clearing), abi.encodeCall(PairClearinghouse.executeSingle, (a, resumeSig, _single(1990e6))));
        vm.prank(_curator(true));
        vault1.closeFlow();
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(bytes4(token.callbackResult()), PairClearinghouse.NonceAlreadyUsed.selector);
        assertFalse(_isOpen(vault1));
    }

    function test_held_callbackDuringOpenCannotExitOrSettle() public {
        CallbackTestToken token = CallbackTestToken(address(coin0));
        token.arm(address(vault1), abi.encodeCall(StrategyVault.exit, (1, investor1, 0, 0)));
        _open(true, true, 1 ether, 1990e6);
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(bytes4(token.callbackResult()), REENTRANT);
        PairClearinghouse.Intent memory y = intent(false, false, 1600e6, 0.79 ether);
        y.nonce = 2;
        CallbackTestToken token1 = CallbackTestToken(address(coin1));
        token1.arm(address(clearing), abi.encodeCall(PairClearinghouse.executeSingle, (y, sign(y, MANAGER_KEY_2), _single(0.8 ether))));
        _open(false, true, 1 ether, 1990e6);
        assertTrue(token1.attempted());
        assertFalse(token1.succeeded());
        assertEq(bytes4(token1.callbackResult()), REENTRANT);
        assertFalse(clearing.nonceUsed(address(vault2), 2));
    }
}

/// @dev ERC-1271 curator: consent to rest is a FlowIntent signature checked by the wallet,
/// and the resume needs none.
contract RefuteContractCuratorTest is RefuteBase {
    ContractCuratorWallet private wallet;

    function setUp() public override {
        wallet = new ContractCuratorWallet(vm.addr(MANAGER_KEY_1));
        super.setUp();
    }

    function curatorAddress(bool first) internal view override returns (address) {
        return first ? address(wallet) : super.curatorAddress(false);
    }

    function test_held_contractCuratorFlowConsentAndResume() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory atomicSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, atomicSig);
        bytes memory resumeSig = sign(a, MANAGER_KEY_1);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        assertEq(vault1.curator(), address(wallet));
        _swap(false, -500e6);
        (uint256 c0,) = _claims(vault1);
        clearing.executeSingle(a, resumeSig, _single(1990e6));
        assertFalse(_isOpen(vault1));
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, flowSig);
        // the wallet is the curator for closeFlow too; its signer is not
        _next(policy.minRebalanceInterval);
        PairClearinghouse.Intent memory b = intent(true, true, 1 ether, 1990e6);
        b.nonce = 2;
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        vm.prank(vm.addr(MANAGER_KEY_1));
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        vault1.closeFlow();
        vm.prank(address(wallet));
        vault1.closeFlow();
        assertFalse(_isOpen(vault1));
    }
}
