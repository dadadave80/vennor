// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {RefuteBase} from "test/refute/RefuteLifecycle.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";

/// @dev Item 2: settlement admission (Amendment 3.3) on the external-oracle fixture, trading open.
contract Review3AdmissionTest is RefuteBase {
    uint256 private constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    function _flowSettledCount(Vm.Log[] memory logs, address vault) internal view returns (uint256 count) {
        (count,,) = FlowLogs.flowSettled(logs, address(clearing), vault);
    }

    /// The high-s twin and the 64-byte compact form of the curator's Intent signature do not resume.
    function test_Review3_malleableAndCompactSignaturesDoNotResume() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MANAGER_KEY_1, clearing.hashIntent(a));
        bytes memory highS = abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        bytes32 vs = bytes32(uint256(s) | (uint256(v - 27) << 255));
        bytes memory compact = abi.encodePacked(r, vs);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, highS, _single(1990e6));
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(a, compact, _single(1990e6));
        clearing.executeSingle(a, abi.encodePacked(r, s, v), _single(1990e6));
    }

    /// A settled resume cannot be replayed through either entry point, nor reopened.
    function test_Review3_aSettledResumeIsDeadEverywhere() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        bytes memory resume = sign(a, MANAGER_KEY_1);
        bytes memory rest = signFlow(a, MANAGER_KEY_1);
        _swap(false, -500e6);
        clearing.executeSingle(a, resume, _single(1990e6));
        _next(61);
        a.positionEpoch = vault1.positionEpoch();
        // the old struct's signatures are bound to the old epoch; both entry points refuse the replay
        PairClearinghouse.Intent memory old = intent(true, true, 1 ether, 1990e6);
        old.positionEpoch = a.positionEpoch - 1;
        old.validAfter = a.validAfter;
        old.deadline = a.deadline;
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(old, resume, _single(1990e6));
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.execute(old, b, resume, sb, crossedFill());
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.openFlow(old, rest);
    }

    /// The first flow's Intent signature cannot settle a second flow on the same vault, nor can it
    /// run as a plain intent while the second flow is open.
    function test_Review3_aFirstFlowsSignatureCannotTouchASecondFlow() public {
        PairClearinghouse.Intent memory f1 = _open(true, true, 1 ether, 1990e6);
        bytes memory s1 = sign(f1, MANAGER_KEY_1);
        vm.prank(_curator(true));
        vault1.closeFlow();
        PairClearinghouse.Intent memory f2 = intent(true, true, 0.5 ether, 995e6);
        f2.nonce = 2;
        clearing.openFlow(f2, signFlow(f2, MANAGER_KEY_1));
        _swap(false, -200e6);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(f1, s1, _single(1990e6));
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.execute(f1, b, s1, sb, crossedFill());
        // f2's own FlowIntent signature does not resume it either
        bytes memory f2rest = signFlow(f2, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(f2, f2rest, _single(995e6));
        // the plain Intent on the second flow's struct does
        clearing.executeSingle(f2, sign(f2, MANAGER_KEY_1), _single(995e6));
        assertFalse(_isOpen(vault1));
    }

    /// In a pair, one leg resumes its flow and the other runs as a plain intent. The plain leg
    /// needs its Intent signature, not a FlowIntent one, and spends its nonce; the resumed leg's
    /// nonce is not checked. A plain intent on the flowing vault is refused while the flow is open.
    function test_Review3_aPairWithOneResumingLeg() public {
        PairClearinghouse.Intent memory a = _open(true, true, 1 ether, 1990e6);
        _swap(false, -500e6);
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        PairClearinghouse.Intent memory other = intent(true, true, 1 ether, 1990e6);
        other.nonce = 7;
        bytes memory so = sign(other, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        bytes memory fb = signFlow(b, MANAGER_KEY_2);
        PairClearinghouse.FillPlan memory plan = crossedFill();
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.execute(other, b, so, sb, plan);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        plan = PairClearinghouse.FillPlan(true, 0, 0.049 ether, 0, 0);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, fb, plan);
        vm.recordLogs();
        clearing.execute(a, b, sa, sb, plan);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_flowSettledCount(logs, address(vault1)), 1);
        assertEq(_flowSettledCount(logs, address(vault2)), 0);
        assertTrue(clearing.nonceUsed(address(vault2), b.nonce));
    }

    /// openFlow refuses a plain Intent signature, and a second FlowIntent while a flow is open.
    function test_Review3_openFlowNeedsTheFlowIntentAndOneFlowAtATime() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory plain = sign(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(a, plain);
        clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        PairClearinghouse.Intent memory c = intent(true, true, 0.5 ether, 995e6);
        c.nonce = 2;
        bytes memory fc = signFlow(c, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.openFlow(c, fc);
        assertFalse(clearing.nonceUsed(address(vault1), 2), "the refused open did not spend its nonce");
    }
}

/// @dev One curator key on both vaults: neither signature type crosses from one vault to the other.
contract Review3AdmissionOneCuratorTest is RefuteBase {
    function curatorAddress(bool) internal view override returns (address) {
        return vm.addr(MANAGER_KEY_1);
    }

    function test_Review3_oneCuratorsSignaturesDoNotCrossVaults() public {
        PairClearinghouse.Intent memory a = intent(true, true, 1 ether, 1990e6);
        PairClearinghouse.Intent memory b = intent(false, false, 1600e6, 0.79 ether);
        // vault1's FlowIntent signature cannot open vault2's struct, and the reverse
        bytes memory fa = signFlow(a, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.openFlow(b, fa);
        clearing.openFlow(a, fa);
        clearing.openFlow(b, signFlow(b, MANAGER_KEY_1));
        _swap(false, -300e6);
        _swap(true, -0.1 ether);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_1);
        PairClearinghouse.FillPlan memory plan = PairClearinghouse.FillPlan(true, 0, 0, 0, 0);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, sa, plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sb, sb, plan);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.executeSingle(b, sa, _single(0.79 ether));
        // a struct naming vault2 but carrying vault1's flow fields is not vault2's flow
        PairClearinghouse.Intent memory forged = a;
        forged.vault = address(vault2);
        forged.policyHash = vault2.policyHash();
        bytes memory sf = sign(forged, MANAGER_KEY_1);
        vm.expectRevert(PairClearinghouse.FlowActive.selector);
        clearing.executeSingle(forged, sf, _single(1990e6));
    }
}
