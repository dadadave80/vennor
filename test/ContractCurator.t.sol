// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture} from "./helpers/NativeFixture.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

contract ContractCuratorWallet is IERC1271 {
    address public immutable signer;
    constructor(address owner) { signer = owner; }
    function isValidSignature(bytes32 digest, bytes memory signature) external view returns (bytes4) {
        return ECDSA.recover(digest, signature) == signer ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

contract ContractCuratorTest is NativeFixture {
    ContractCuratorWallet private wallet;
    function setUp() public override {
        wallet = new ContractCuratorWallet(vm.addr(MANAGER_KEY_1));
        super.setUp();
    }
    function curatorAddress(bool first) internal view override returns (address) {
        return first ? address(wallet) : super.curatorAddress(false);
    }
    function testContractCuratorAuthorizesNativeTransition() public {
        (VennorTypes.Intent memory a, VennorTypes.Intent memory b) = pair();
        executePair(a, b, crossedFill());
        assertTrue(clearing.nonceUsed(address(vault1), 1));
        assertEq(vault1.curator(), address(wallet));
    }
    function testContractCuratorAuthorizesStandaloneTransition() public {
        VennorTypes.Intent memory a = intent(true, true, 1 ether, 1990e6);
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), VennorTypes.SingleFillPlan(1995e6, 0));
        assertTrue(clearing.nonceUsed(address(vault1), a.nonce));
    }

    function testInvalidContractCuratorSignatureIsRejected() public {
        (VennorTypes.Intent memory a, VennorTypes.Intent memory b) = pair();
        bytes memory wrong = sign(a, MANAGER_KEY_2);
        bytes memory other = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, wrong, other, crossedFill());
    }
}
