// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {StrategyVault} from "../../src/StrategyVault.sol";

/// @dev The curator consents to open for the longest window the vault allows, then anyone activates.
function consentAndActivate(Vm vm, StrategyVault v) returns (uint128) {
    renewConsent(vm, v);
    return v.activate(1);
}

/// @dev The curator consents again for the longest window, for a first swap more than MAX_OPEN_CONSENT
/// after activation.
function renewConsent(Vm vm, StrategyVault v) {
    uint48 until = uint48(vm.getBlockTimestamp() + v.MAX_OPEN_CONSENT());
    address curator = v.curator();
    vm.prank(curator);
    v.approveOpen(until);
}
