// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {NativeFixture} from "test/helpers/NativeFixture.sol";

contract VennorDomainTest is NativeFixture {
    function digest(string memory domainName, VennorTypes.Intent memory a) private view returns (bytes32) {
        bytes32 separator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(domainName)),
                keccak256("1"),
                block.chainid,
                address(clearing)
            )
        );
        return keccak256(abi.encodePacked(hex"1901", separator, keccak256(abi.encode(clearing.INTENT_TYPEHASH(), a))));
    }

    function test_newDomainRejectsLegacyMandateSignature() public {
        (VennorTypes.Intent memory a, VennorTypes.Intent memory b) = pair();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MANAGER_KEY_1, digest("MandateClearinghouse", a));
        bytes memory sa = abi.encodePacked(r, s, v);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        vm.expectRevert(PairClearinghouse.InvalidSignature.selector);
        clearing.execute(a, b, sa, sb, crossedFill());
        assertFalse(clearing.nonceUsed(a.vault, a.nonce));
        assertEq(clearing.hashIntent(a), digest("VennorClearinghouse", a));
        assertEq(vault1.name(), "Vennor Vault Share");
        assertEq(vault1.symbol(), "vVNR");
    }
}
