// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {WorkspaceRebalancer} from "src/demo/WorkspaceRebalancer.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {NativeTestOracle} from "test/helpers/NativeFixture.sol";
import {CallbackTestToken} from "test/Reentrancy.t.sol";

contract WorkspaceRebalancerTest is Test {
    address private constant INSTALLER = 0xDAdaDA4E8038641212262Fd94E816d4A57CDC751;
    address private constant VISITOR = address(0xBEEF);
    uint256 private constant LOT = 0.1 ether;
    WorkspaceRebalancer private runner;
    PairClearinghouse private clearing;
    StrategyVault private vaultA;
    StrategyVault private vaultB;
    CallbackTestToken private coin0;
    CallbackTestToken private coin1;
    NativeTestOracle private oracle;
    bytes32 private digestA;
    bytes32 private digestB;
    bool private signaturesChecked;

    function setUp() public {
        vm.chainId(1301);
        vm.warp(1_800_000_000);
        vm.prank(INSTALLER);
        runner = new WorkspaceRebalancer();
        PoolManager manager = new PoolManager(address(this));
        clearing = new PairClearinghouse(manager, address(this));
        CallbackTestToken x = new CallbackTestToken();
        CallbackTestToken y = new CallbackTestToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        coin0.setDecimals(18);
        coin1.setDecimals(18);
        oracle = new NativeTestOracle();
        oracle.set(1 ether, 0, uint64(block.timestamp));
        address hookAddress = address(uint160(VENNOR_HOOK_FLAGS));
        deployCodeTo("VennorHook.sol:VennorHook", abi.encode(manager, address(this)), hookAddress);
        VennorHook hook = VennorHook(hookAddress);
        PoolKey memory pool = PoolKey(Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), 3000, 60, IHooks(hookAddress));
        VennorTypes.Mandate memory policy = VennorTypes.Mandate({
            initialLower: -1200, initialUpper: 1200, minWidth: 120, maxWidth: 3600, maxCenterDeviation: 1200,
            maxSpotDeviation: 29, minRebalanceInterval: 1, oracleMaxAge: 60,
            depositClose: uint64(block.timestamp + 10), expiry: uint64(block.timestamp + 3650 days),
            maxIdleBps: 5000, minBaseValueBps: 0, maxBaseValueBps: 10000,
            maxActionCostBps: 1, sessionBudgetQuote: 1e15, roundingToleranceQuote: 10
        });
        vaultA = new StrategyVault(manager, pool, address(runner), address(clearing), oracle, policy, address(this));
        vaultB = new StrategyVault(manager, pool, address(runner), address(clearing), oracle, policy, address(this));
        hook.registerVault(address(vaultA));
        hook.registerVault(address(vaultB));
        hook.seal();
        clearing.registerPair(address(vaultA), address(vaultB));
        manager.initialize(pool, uint160(1) << 96);
        coin0.mint(address(this), 2 ether);
        coin1.mint(address(this), 2 ether);
        coin0.approve(address(vaultA), 1 ether);
        coin1.approve(address(vaultA), 1 ether);
        coin0.approve(address(vaultB), 1 ether);
        coin1.approve(address(vaultB), 1 ether);
        vaultA.deposit(1 ether, 1 ether, 1 ether, INSTALLER);
        vaultB.deposit(1 ether, 1 ether, 1 ether, INSTALLER);
        vm.warp(block.timestamp + 10);
    }

    function test_runtimeMatchesPublicDeployment() public view {
        assertEq(address(runner).codehash, 0x3c59caf34e0056348f9f68353987a374b1185161ad2439aa90a407d996de2834);
    }

    function test_activateRequiresInstallerAndRunsOnlyOnce() public {
        vm.prank(VISITOR);
        vm.expectRevert("Already configured or unauthorized");
        runner.activate(clearing);
        assertEq(address(runner.clearinghouse()), address(0));
        _activate();
        assertEq(address(runner.clearinghouse()), address(clearing));
        assertEq(uint8(vaultA.phase()), uint8(VennorTypes.Phase.Active));
        assertEq(uint8(vaultB.phase()), uint8(VennorTypes.Phase.Active));
        assertEq(vaultA.openConsentUntil(), 0);
        assertEq(vaultB.openConsentUntil(), 0);
        vm.prank(INSTALLER);
        vm.expectRevert("Already configured or unauthorized");
        runner.activate(clearing);
    }

    function test_rebalanceSettlesBothLotsAtOneToOneAndAlternates() public {
        _activate();
        assertEq(runner.LOT(), LOT);
        _assertExchange(true);
        assertEq(vaultA.positionEpoch(), 2);
        assertEq(vaultB.positionEpoch(), 2);
        vm.warp(block.timestamp + 1);
        _assertExchange(false);
        assertEq(vaultA.positionEpoch(), 3);
        assertEq(vaultB.positionEpoch(), 3);
        assertEq(coin0.balanceOf(VISITOR), 0);
        assertEq(coin1.balanceOf(VISITOR), 0);
    }

    function test_signatureAuthorizesOnlyClearinghouseAndCurrentIntentsDuringRebalance() public {
        _activate();
        digestA = clearing.hashIntent(_intent(vaultA, true));
        digestB = clearing.hashIntent(_intent(vaultB, false));
        _assertSignaturesRevoked();
        coin0.arm(address(this), abi.encodeCall(this.checkSignaturesDuringSettlement, ()));
        runner.rebalance();
        assertTrue(coin0.attempted());
        assertTrue(coin0.succeeded());
        assertTrue(signaturesChecked);
        _assertSignaturesRevoked();
    }

    function checkSignaturesDuringSettlement() external {
        assertEq(msg.sender, address(coin0));
        assertEq(runner.isValidSignature(digestA, ""), bytes4(0xffffffff));
        assertEq(runner.isValidSignature(digestB, ""), bytes4(0xffffffff));
        vm.startPrank(address(clearing));
        assertEq(runner.isValidSignature(digestA, ""), bytes4(0x1626ba7e));
        assertEq(runner.isValidSignature(digestB, ""), bytes4(0x1626ba7e));
        assertEq(runner.isValidSignature(keccak256("another intent"), ""), bytes4(0xffffffff));
        assertEq(runner.isValidSignature(bytes32(0), ""), bytes4(0xffffffff));
        assertEq(runner.isValidSignature(digestA, hex"01"), bytes4(0xffffffff));
        vm.stopPrank();
        signaturesChecked = true;
    }

    function test_reentrantRebalanceRevertsWhileOuterSettlementCompletes() public {
        _activate();
        coin0.arm(address(runner), abi.encodeCall(WorkspaceRebalancer.rebalance, ()));
        _assertExchange(true);
        assertTrue(coin0.attempted());
        assertFalse(coin0.succeeded());
        assertEq(coin0.callbackResult(), abi.encodeWithSignature("Error(string)", "Workspace unavailable"));
        assertEq(vaultA.positionEpoch(), 2);
        assertEq(vaultB.positionEpoch(), 2);
    }

    function _activate() private {
        vm.prank(INSTALLER);
        runner.activate(clearing);
        vm.warp(block.timestamp + 1);
    }

    function _assertSignaturesRevoked() private {
        vm.startPrank(address(clearing));
        assertEq(runner.isValidSignature(digestA, ""), bytes4(0xffffffff));
        assertEq(runner.isValidSignature(digestB, ""), bytes4(0xffffffff));
        vm.stopPrank();
    }

    function _assertExchange(bool _vaultASells0) private {
        (uint256 beforeA0, uint256 beforeA1) = vaultA.totalAssets();
        (uint256 beforeB0, uint256 beforeB1) = vaultB.totalAssets();
        vm.recordLogs();
        vm.prank(VISITOR);
        bytes32 batchId = runner.rebalance();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 fills;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(clearing) || logs[i].topics[0] != PairClearinghouse.VaultSettled.selector) continue;
            assertEq(logs[i].topics[1], batchId);
            assertEq(logs[i].topics[2], bytes32(uint256(uint160(fills == 0 ? address(vaultA) : address(vaultB)))));
            (, uint256 sold, uint256 matchedSell, uint256 matchedBuy, uint256 residualSell, uint256 residualBuy) =
                abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256, uint256));
            assertEq(sold, LOT);
            assertEq(matchedSell, LOT);
            assertEq(matchedBuy, LOT);
            assertEq(residualSell, 0);
            assertEq(residualBuy, 0);
            ++fills;
        }
        assertEq(fills, 2);
        (uint256 afterA0, uint256 afterA1) = vaultA.totalAssets();
        (uint256 afterB0, uint256 afterB1) = vaultB.totalAssets();
        assertApproxEqAbs(afterA0, _vaultASells0 ? beforeA0 - LOT : beforeA0 + LOT, 10);
        assertApproxEqAbs(afterA1, _vaultASells0 ? beforeA1 + LOT : beforeA1 - LOT, 10);
        assertApproxEqAbs(afterB0, _vaultASells0 ? beforeB0 + LOT : beforeB0 - LOT, 10);
        assertApproxEqAbs(afterB1, _vaultASells0 ? beforeB1 - LOT : beforeB1 + LOT, 10);
    }

    function _intent(StrategyVault _vault, bool _sell0) private view returns (VennorTypes.Intent memory intent_) {
        VennorTypes.Position memory position = _vault.position();
        intent_.vault = address(_vault);
        intent_.poolId = _vault.poolId();
        intent_.policyHash = _vault.policyHash();
        intent_.positionEpoch = _vault.positionEpoch();
        intent_.nonce = intent_.positionEpoch;
        intent_.validAfter = uint64(block.timestamp);
        intent_.deadline = uint64(block.timestamp);
        intent_.lower = position.lower;
        intent_.upper = position.upper;
        intent_.sellToken0 = _sell0;
        intent_.sellAmount = LOT;
        intent_.minBuyAmount = LOT;
        intent_.minLiquidity = 1;
        intent_.maxActionCostQuote = 10;
        intent_.minPriceWad = 1 ether;
        intent_.maxPriceWad = 1 ether;
    }
}
