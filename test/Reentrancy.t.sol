// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture, NativeTestToken} from "./helpers/NativeFixture.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {StrategyVault} from "../src/StrategyVault.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";

/// @dev Adversarial fixture transfers exact amounts but attempts one callback.
/// The normal benchmark uses NativeTestToken without this additional behavior.
contract CallbackTestToken is NativeTestToken {
    address private callbackTarget;
    bytes private callbackData;
    bool private armed;
    bool public attempted;
    bool public succeeded;
    bytes public callbackResult;

    function arm(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
        armed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed) {
            armed = false;
            attempted = true;
            (succeeded, callbackResult) = callbackTarget.call(callbackData);
        }
    }
}

contract ReentrancyTest is NativeFixture {
    function makeToken() internal override returns (NativeTestToken) {
        return new CallbackTestToken();
    }

    function testExitRejectsTokenCallbackReentry() public {
        CallbackTestToken token = CallbackTestToken(address(coin0));
        token.arm(address(vault1), abi.encodeCall(StrategyVault.exit, (1, investor1, 0, 0)));
        vm.prank(investor1);
        vault1.exit(0.5 ether, investor1, 0, 0);
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(token.callbackResult(), abi.encodeWithSignature("ReentrancyGuardReentrantCall()"));
        assertEq(vault1.totalSupply(), 0.5 ether);
    }

    function testSingleRejectsTokenCallbackReentry() public {
        CallbackTestToken token = CallbackTestToken(address(coin0));
        VennorTypes.Intent memory a = intent(true, true, 1 ether, 1990e6);
        bytes memory sig = sign(a, MANAGER_KEY_1);
        VennorTypes.SingleFillPlan memory plan = VennorTypes.SingleFillPlan(1995e6, 0);
        token.arm(address(clearing), abi.encodeCall(PairClearinghouse.executeSingle, (a, sig, plan)));
        clearing.executeSingle(a, sig, plan);
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(token.callbackResult(), abi.encodeWithSignature("ReentrancyGuardReentrantCall()"));
    }

    function testBatchRejectsTokenCallbackReentry() public {
        CallbackTestToken token = CallbackTestToken(address(coin0));
        (VennorTypes.Intent memory a, VennorTypes.Intent memory b) = pair();
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        VennorTypes.FillPlan memory fill = crossedFill();
        token.arm(address(clearing), abi.encodeCall(PairClearinghouse.execute, (a, b, sa, sb, fill)));
        clearing.execute(a, b, sa, sb, fill);
        assertTrue(token.attempted());
        assertFalse(token.succeeded());
        assertEq(token.callbackResult(), abi.encodeWithSignature("ReentrancyGuardReentrantCall()"));
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
    }
}
