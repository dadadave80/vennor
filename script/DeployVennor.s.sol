// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {VennorFactory} from "src/VennorFactory.sol";

contract DeployVennor is Script {
    struct Environment {
        uint256 chainId;
        address sender;
        uint64 nonce;
        address[4] contracts; // Manager, token0, token1, oracle.
        bytes32[4] codeHashes;
        bytes32[3] helperHashes; // Runtime with the predicted factory immutable.
        bytes32 buildId;
    }

    function stage(bytes calldata encodedEnvironment) external returns (address factory) {
        Environment memory env = abi.decode(encodedEnvironment, (Environment));
        _checkEnvironment(env);
        require(vm.getNonce(env.sender) == env.nonce, "nonce changed");
        factory = vm.computeCreateAddress(env.sender, env.nonce + 3);
        string[3] memory artifacts = [
            "ClearinghouseDeployer.sol:ClearinghouseDeployer",
            "HookDeployer.sol:HookDeployer",
            "VaultDeployer.sol:VaultDeployer"
        ];
        address[3] memory helpers;
        vm.startBroadcast(env.sender);
        for (uint256 i; i < 3; ++i) {
            require(vm.getNonce(env.sender) == env.nonce + i, "helper nonce changed");
            address helper = deployCode(artifacts[i], abi.encode(factory));
            require(helper == vm.computeCreateAddress(env.sender, env.nonce + i), "helper address");
            require(
                helper.codehash == env.helperHashes[i] && FactoryBound(helper).factory() == factory, "helper identity"
            );
            helpers[i] = helper;
        }
        require(vm.getNonce(env.sender) == env.nonce + 3, "factory nonce changed");
        address actual = deployCode(
            "VennorFactory.sol:VennorFactory",
            abi.encode(
                env.contracts[0],
                env.contracts[1],
                env.contracts[2],
                env.contracts[3],
                helpers[0],
                helpers[1],
                helpers[2],
                env.buildId
            )
        );
        vm.stopBroadcast();
        require(actual == factory, "factory address");
    }

    /// @notice Local simulation entrypoint. Recheck the mined configuration with predictPair before signing.
    function mine(address factoryAddress, address payer, bytes calldata configAndSeeds)
        external
        view
        returns (uint256 salt)
    {
        (VennorFactory.PairConfig memory cfg, VennorFactory.Seed[2] memory seeds) =
            abi.decode(configAndSeeds, (VennorFactory.PairConfig, VennorFactory.Seed[2]));
        VennorFactory factory = VennorFactory(factoryAddress);
        bytes32 build = factory.buildId();
        address hookHelper = address(factory.hookDeployer());
        bytes32 initHash =
            keccak256(abi.encodePacked(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(cfg.manager, factory)));
        uint256 scratch;
        assembly ("memory-safe") { scratch := mload(0x40) }
        for (;; ++salt) {
            cfg.salt = bytes32(salt);
            bytes32 id = keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, factory, payer, cfg, seeds, build));
            bytes32 hookSalt = keccak256(abi.encode(id, bytes32("hook")));
            address hook =
                address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", hookHelper, hookSalt, initHash)))));
            if (uint160(hook) & 0x3fff == 0x2a00) {
                require(factory.predictPair(cfg, seeds, payer).hook == hook, "prediction formula");
                return salt;
            }
            // Discard this candidate's temporary encodings before hashing the next one.
            assembly ("memory-safe") { mstore(0x40, scratch) }
        }
    }

    function _checkEnvironment(Environment memory env) private view {
        require(block.chainid == env.chainId, "chain changed");
        for (uint256 i; i < 4; ++i) {
            require(
                env.contracts[i].code.length != 0 && env.contracts[i].codehash == env.codeHashes[i], "environment code"
            );
        }
    }

    function seed(
        bytes calldata encodedEnvironment,
        bytes32 stagedFactoryHash,
        address payer,
        bytes calldata configAndSeeds
    ) external returns (VennorFactory.Deployment memory deployment) {
        (VennorFactory.PairConfig memory cfg, VennorFactory.Seed[2] memory seeds) =
            abi.decode(configAndSeeds, (VennorFactory.PairConfig, VennorFactory.Seed[2]));
        Environment memory env = abi.decode(encodedEnvironment, (Environment));
        _checkEnvironment(env);
        address factoryAddress = vm.computeCreateAddress(env.sender, env.nonce + 3);
        require(factoryAddress.code.length > 0 && factoryAddress.codehash == stagedFactoryHash, "factory code");
        require(
            address(cfg.manager) == env.contracts[0] && cfg.currency0 == env.contracts[1]
                && cfg.currency1 == env.contracts[2] && address(cfg.oracle) == env.contracts[3],
            "seed environment"
        );
        VennorFactory factory = VennorFactory(factoryAddress);
        require(factory.buildId() == env.buildId, "factory build");
        VennorFactory.Deployment memory prediction = factory.predictPair(cfg, seeds, payer);
        require(uint160(prediction.hook) & 0x3fff == 0x2a00, "hook permission bits");
        vm.startBroadcast(payer);
        SafeERC20.forceApprove(IERC20(cfg.currency0), factoryAddress, seeds[0].amount0 + seeds[1].amount0);
        SafeERC20.forceApprove(IERC20(cfg.currency1), factoryAddress, seeds[0].amount1 + seeds[1].amount1);
        deployment = factory.createPair(cfg, seeds);
        vm.stopBroadcast();
        require(keccak256(abi.encode(deployment)) == keccak256(abi.encode(prediction)), "deployment differs");
    }
}
