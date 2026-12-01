// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {RefuteBase} from "test/refute/RefuteLifecycle.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {ContractCuratorWallet} from "test/ContractCurator.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

/// @dev Spec 3.3: a vault with an open flow settles only with its curator's signature over the
/// plain Intent digest of the intent that opened the flow. The nonce is not spent again. External-oracle
/// fixture (reference fixed at QUOTE).
contract Round3ResumeTest is RefuteBase {
    function _settledFlow(Vm.Log[] memory logs, address vault) internal view returns (uint256 count) {
        (count,,) = FlowLogs.flowSettled(logs, address(clearing), vault);
    }

    /// The FlowIntent signature that rested the order cannot settle it; the Intent signature over the
    /// same struct does, resuming the flow without spending a nonce.
    function test_aFlowIntentSignatureCannotResume() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        bytes memory otherKey = sign(a, MANAGER_KEY_2);
        bytes memory intentSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, flowSig, _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, otherKey, _single(1990e6));
        assertTrue(_isOpen(vault1), "nothing settled");

        vm.recordLogs();
        clearing.executeSingle(a, intentSig, _single(1990e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_settledFlow(logs, address(vault1)), 1, "settled as the flow's resume");
        assertFalse(_isOpen(vault1));
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
    }

    /// The resume path checks the curator's Intent signature in the pair path too, per leg.
    function test_aPairResumeNeedsEachFlowLegsIntentSignature() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = _open(false, false, 2000e6, 0.995 ether);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        bytes memory fa = signFlow(a, MANAGER_KEY_1);
        bytes memory fb = signFlow(b, MANAGER_KEY_2);
        PairClearinghouse.FillPlan memory plan = PairClearinghouse.FillPlan(true, 0, 0, 0, 0);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, "", plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, "", sb, plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, fa, fb, plan);
        vm.recordLogs();
        clearing.execute(a, b, sa, sb, plan);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_settledFlow(logs, address(vault1)), 1);
        assertEq(_settledFlow(logs, address(vault2)), 1);
    }

    /// An Intent signature used while no flow is open is a plain intent: it settles the whole leg
    /// with no flow credit and spends the nonce, so the FlowIntent on that nonce can no longer open.
    function test_anIntentSignatureUsedBeforeOpenFlowExecutesAsAPlainIntent() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        vm.recordLogs();
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), _single(1995e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_settledFlow(logs, address(vault1)), 0, "no flow credited");
        FlowLogs.Leg memory leg = FlowLogs.vaultSettled(logs, address(clearing), address(vault1));
        assertTrue(leg.found);
        assertEq(leg.sold, 1 ether, "the whole leg, as a plain intent");
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(a, flowSig);
        assertFalse(_isOpen(vault1));
    }

    /// After the curator closes the flow, its Intent signature is dead: the nonce was spent at open.
    function test_theIntentSignatureIsDeadAfterCloseFlow() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        vm.prank(_curator(true));
        vault1.closeFlow();
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, sig, _single(1990e6));
    }

    /// An exit closes the flow inside its own unlock; the Intent signature is dead after it too.
    function test_theIntentSignatureIsDeadAfterAnExitForcesTheClose() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        vm.prank(investor1);
        vault1.exit(0.25 ether, investor1, 0, 0);
        assertFalse(_isOpen(vault1), "the exit swept the flow");
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, sig, _single(1990e6));
    }
}

/// @dev The same rule with an ERC-1271 curator: the wallet validates the Intent signature of its
/// signer at resume, and nothing else resumes.
contract Round3ResumeContractCuratorTest is RefuteBase {
    ContractCuratorWallet private wallet;

    function setUp() public override {
        wallet = new ContractCuratorWallet(vm.addr(MANAGER_KEY_1));
        super.setUp();
    }

    function curatorAddress(bool first) internal view override returns (address) {
        return first ? address(wallet) : super.curatorAddress(false);
    }

    function test_anErc1271CuratorsIntentSignatureResumes() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        assertEq(vault1.curator(), address(wallet));
        _swap(false, -500e6);
        bytes memory flowSig = signFlow(a, MANAGER_KEY_1);
        bytes memory otherKey = sign(a, MANAGER_KEY_2);
        bytes memory intentSig = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, "", _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, flowSig, _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, otherKey, _single(1990e6));
        vm.recordLogs();
        clearing.executeSingle(a, intentSig, _single(1990e6));
        (uint256 count,,) = FlowLogs.flowSettled(vm.getRecordedLogs(), address(clearing), address(vault1));
        assertEq(count, 1);
        assertFalse(_isOpen(vault1));
    }
}
