// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {ContractCuratorWallet} from "test/ContractCurator.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

contract SDKParityTest is NativeFixture {
    ContractCuratorWallet private wallet;


    function setUp() public override {
        wallet = new ContractCuratorWallet(vm.addr(MANAGER_KEY_1));
        super.setUp();
    }

    function curatorAddress(bool first) internal view override returns (address) {
        return first ? address(wallet) : super.curatorAddress(false);
    }

    function test_sdkVectorsVerifyEoaAndContractWalletInOneSettlement() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.nonce = 2 ** 255 + 381;
        b.nonce = type(uint256).max;
        bytes32 digestA = clearing.hashIntent(a);
        bytes32 digestB = clearing.hashIntent(b);
        bytes32 flowDigestA = clearing.hashFlowIntent(a);
        bytes32 flowDigestB = clearing.hashFlowIntent(b);
        executePair(a, b, crossedFill());
        assertEq(vault1.curator(), address(wallet));
        assertEq(vault2.curator(), vm.addr(MANAGER_KEY_2));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
        assertEq(a.policyHash, keccak256(abi.encode(policy)));
        assertEq(b.policyHash, a.policyHash);

        string memory id = "vectors";
        vm.serializeString(id, "chainId", vm.toString(block.chainid));
        vm.serializeAddress(id, "verifyingContract", address(clearing));
        vm.serializeBytes(id, "policyData", abi.encode(policy));
        vm.serializeBytes32(id, "policyHash", a.policyHash);
        vm.serializeBytes(id, "erc1271Intent", abi.encode(a));
        vm.serializeBytes32(id, "erc1271Digest", digestA);
        vm.serializeBytes(id, "eoaIntent", abi.encode(b));
        vm.serializeBytes32(id, "flowIntentTypehash", clearing.FLOW_INTENT_TYPEHASH());
        vm.serializeBytes32(id, "erc1271FlowDigest", flowDigestA);
        vm.serializeBytes32(id, "eoaFlowDigest", flowDigestB);
        string memory json = vm.serializeBytes32(id, "eoaDigest", digestB);
        // CREATE2 hook addresses, and therefore signed pool IDs, depend on the compiler bytecode.
        string memory vector = "evidence/sdk-parity-solar.json";
        if (vm.envOr("VENNOR_EXPORT_SDK_VECTORS", false)) {
            vm.writeJson(json, vector);
        } else {
            // Decode the object to ignore JSON indentation and key order.
            assertEq(vm.parseJson(json), vm.parseJson(vm.readFile(vector)), "regenerate and review SDK vectors");
        }
    }

    /// @dev The vector's two Intents rest as flows: the ERC-1271 wallet's FlowIntent signature and the
    /// EOA's are both accepted on-chain, and each flow id is the vector's FlowIntent digest.
    function test_sdkFlowVectorsOpenWithEoaAndContractWallet() public {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        a.nonce = 2 ** 255 + 381;
        b.nonce = type(uint256).max;
        bytes32 flowA = clearing.openFlow(a, signFlow(a, MANAGER_KEY_1));
        bytes32 flowB = clearing.openFlow(b, signFlow(b, MANAGER_KEY_2));
        assertEq(flowA, clearing.hashFlowIntent(a));
        assertEq(flowB, clearing.hashFlowIntent(b));
        assertTrue(clearing.nonceUsed(a.vault, a.nonce));
        assertTrue(clearing.nonceUsed(b.vault, b.nonce));
        (bool openA,,,,, bytes32 idA) = vault1.flow();
        (bool openB,,,,, bytes32 idB) = vault2.flow();
        assertTrue(openA && openB);
        assertEq(idA, flowA);
        assertEq(idB, flowB);
        assertEq(vault1.curator(), address(wallet));
        if (!vm.envOr("VENNOR_EXPORT_SDK_VECTORS", false)) {
            string memory vector = vm.readFile("evidence/sdk-parity-solar.json");
            assertEq(abi.encode(a), vm.parseJsonBytes(vector, ".erc1271Intent"));
            assertEq(abi.encode(b), vm.parseJsonBytes(vector, ".eoaIntent"));
            assertEq(flowA, vm.parseJsonBytes32(vector, ".erc1271FlowDigest"));
            assertEq(flowB, vm.parseJsonBytes32(vector, ".eoaFlowDigest"));
        }
    }
}
