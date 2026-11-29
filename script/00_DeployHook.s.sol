// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseScript} from "./base/BaseScript.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorFactory} from "src/VennorFactory.sol";

contract DeployHookScript is BaseScript {
    struct Environment {
        uint256 chainId;
        address sender;
        uint64 nonce;
        address[4] contracts; // Manager, token0, token1, oracle.
        bytes32[4] codeHashes;
        bytes32[3] helperHashes; // Runtime with the predicted factory immutable.
        bytes32 buildId;
    }

    /// @notice Deploy the hook and seed both vaults from the staged, reviewed packet.
    function run() external returns (VennorFactory.Deployment memory) {
        (bytes memory environment, bytes32 factoryHash, bytes memory configAndSeeds) =
            abi.decode(vm.envBytes("VENNOR_DEPLOYMENT_PACKET"), (bytes, bytes32, bytes));
        return seed(environment, factoryHash, getDeployer(), configAndSeeds);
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
        _checkFactory(env, VennorFactory(actual));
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
        factory.predictPair(cfg, seeds, payer); // Validate addresses and seed terms before the salt search.
        bytes32 build = factory.buildId();
        address hookHelper = address(factory.hookDeployer());
        bytes memory initCode = abi.encodePacked(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(cfg.manager, factory));
        uint256 scratch;
        assembly ("memory-safe") { scratch := mload(0x40) }
        for (;; ++salt) {
            cfg.salt = bytes32(salt);
            bytes32 id = keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, factory, payer, cfg, seeds, build));
            bytes32 hookSalt = keccak256(abi.encode(id, bytes32("hook")));
            address hook = HookMiner.computeAddress(hookHelper, uint256(hookSalt), initCode);
            if (uint160(hook) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS && hook.code.length == 0) {
                require(factory.predictPair(cfg, seeds, payer).hook == hook, "prediction formula");
                return salt;
            }
            // Discard this candidate's temporary encodings before hashing the next one.
            assembly ("memory-safe") { mstore(0x40, scratch) }
        }
    }

    function _checkEnvironment(Environment memory env) private view {
        require(block.chainid == env.chainId, "chain changed");
        require(env.sender != address(0), "missing deployment sender");
        require(env.contracts[1] < env.contracts[2], "currency order");
        for (uint256 i; i < 4; ++i) {
            require(
                env.contracts[i].code.length != 0 && env.contracts[i].codehash == env.codeHashes[i], "environment code"
            );
        }
        // This script's build identifier commits to these seven creation-code artifacts in order.
        string[7] memory artifacts = [
            "ClearinghouseDeployer.sol:ClearinghouseDeployer",
            "HookDeployer.sol:HookDeployer",
            "VaultDeployer.sol:VaultDeployer",
            "VennorFactory.sol:VennorFactory",
            "VennorHook.sol:VennorHook",
            "StrategyVault.sol:StrategyVault",
            "PairClearinghouse.sol:PairClearinghouse"
        ];
        bytes32[7] memory creationHashes;
        for (uint256 i; i < artifacts.length; ++i) creationHashes[i] = keccak256(vm.getCode(artifacts[i]));
        require(keccak256(abi.encode(creationHashes)) == env.buildId, "creation build mismatch");
    }

    function _checkFactory(Environment memory env, VennorFactory factory) private view {
        require(factory.buildId() == env.buildId, "factory build");
        require(
            address(factory.manager()) == env.contracts[0] && factory.currency0() == env.contracts[1]
                && factory.currency1() == env.contracts[2] && address(factory.oracle()) == env.contracts[3],
            "factory configuration"
        );
        address[3] memory helpers = [
            address(factory.clearinghouseDeployer()), address(factory.hookDeployer()), address(factory.vaultDeployer())
        ];
        for (uint256 i; i < helpers.length; ++i) {
            address h = helpers[i];
            require(
                h == vm.computeCreateAddress(env.sender, env.nonce + i) && h.code.length != 0
                    && h.codehash == env.helperHashes[i] && FactoryBound(h).factory() == address(factory),
                "staged helper identity"
            );
        }
    }

    function seed(
        bytes memory encodedEnvironment,
        bytes32 stagedFactoryHash,
        address payer,
        bytes memory configAndSeeds
    ) public returns (VennorFactory.Deployment memory deployment) {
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
        _checkFactory(env, factory);
        VennorFactory.Deployment memory prediction = factory.predictPair(cfg, seeds, payer);
        require(uint160(prediction.hook) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS, "hook permission bits");
        require(prediction.clearinghouse.code.length == 0, "pair already staged");
        uint256 amount0 = seeds[0].amount0 + seeds[1].amount0;
        uint256 amount1 = seeds[0].amount1 + seeds[1].amount1;
        require(
            IERC20(cfg.currency0).balanceOf(payer) >= amount0 && IERC20(cfg.currency1).balanceOf(payer) >= amount1,
            "insufficient seed balances"
        );
        vm.startBroadcast(payer);
        SafeERC20.forceApprove(IERC20(cfg.currency0), factoryAddress, amount0);
        SafeERC20.forceApprove(IERC20(cfg.currency1), factoryAddress, amount1);
        deployment = factory.createPair(cfg, seeds);
        vm.stopBroadcast();
        require(keccak256(abi.encode(deployment)) == keccak256(abi.encode(prediction)), "deployment differs");
        require(
            IERC20(cfg.currency0).allowance(payer, factoryAddress) == 0
                && IERC20(cfg.currency1).allowance(payer, factoryAddress) == 0,
            "seed allowance remains"
        );
        VennorHook hook = VennorHook(deployment.hook);
        PairClearinghouse clearing = PairClearinghouse(deployment.clearinghouse);
        require(
            hook.isSealed() && clearing.vaultA() == deployment.vaults[0] && clearing.vaultB() == deployment.vaults[1],
            "pair registration"
        );
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = StrategyVault(deployment.vaults[i]);
            require(
                hook.registeredVault(address(v)) && v.curator() == cfg.curators[i] && v.poolId() == deployment.poolId
                    && v.policyHash() == deployment.policyHashes[i] && v.bootstrapper() == factoryAddress
                    && v.clearinghouse() == address(clearing),
                "seed vault identity"
            );
            require(v.balanceOf(seeds[i].receiver) == 1 ether && v.totalSupply() == 1 ether, "seed cohort shares");
        }
    }
}
