// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseScript} from "./base/BaseScript.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorFactory} from "src/VennorFactory.sol";

contract DeployVennor is BaseScript {
    struct Environment {
        uint256 chainId;
        address sender;
        uint64 nonce;
        address[4] contracts; // Manager, token0, token1, oracle.
        bytes32[4] codeHashes;
        bytes32[3] helperHashes; // Runtime with the predicted factory immutable.
        bytes32 buildId;
    }

    /// @notice Mine the hook address and create the registered, funded pair with the selected wallet.
    function run(
        Environment memory env,
        bytes32 stagedFactoryHash,
        VennorTypes.PairConfig memory cfg,
        VennorTypes.Seed[2] memory seeds
    ) public returns (uint256 salt) {
        VennorFactory factory = _checkedFactory(env, stagedFactoryHash, cfg);
        address payer = getDeployer();
        address expectedHook;
        (cfg.salt, expectedHook) = mine(factory, payer, cfg, seeds);
        VennorTypes.Deployment memory prediction = factory.predictPair(cfg, seeds, payer);
        require(prediction.hook == expectedHook, "hook address mismatch");
        require(prediction.clearinghouse.code.length == 0, "pair already staged");

        vm.startBroadcast(payer);
        _approveSeed(cfg, seeds, payer, address(factory));
        VennorTypes.Deployment memory deployment = factory.createPair(cfg, seeds);
        vm.stopBroadcast();

        _checkSeed(deployment, prediction, factory, cfg, seeds, payer);
        return uint256(cfg.salt);
    }

    function usesTemplateArtifacts() internal pure override returns (bool) {
        return false;
    }

    function stage(bytes memory encodedEnvironment) public returns (address factory) {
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

    function mine(
        VennorFactory factory,
        address payer,
        VennorTypes.PairConfig memory cfg,
        VennorTypes.Seed[2] memory seeds
    ) public view returns (bytes32, address) {
        factory.predictPair(cfg, seeds, payer); // Validate addresses and seed terms before the salt search.
        bytes32 build = factory.buildId();
        address hookHelper = address(factory.hookDeployer());
        bytes memory initCode =
            abi.encodePacked(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(cfg.manager, factory));
        bytes32 initHash = keccak256(initCode);
        uint256 startSalt = uint256(cfg.salt);
        uint256 scratch;
        assembly ("memory-safe") { scratch := mload(0x40) }
        for (uint256 offset; offset < HookMiner.MAX_LOOP; ++offset) {
            uint256 salt;
            unchecked {
                salt = startSalt + offset;
            }
            cfg.salt = bytes32(salt);
            bytes32 id = keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, factory, payer, cfg, seeds, build));
            bytes32 hookSalt = keccak256(abi.encode(id, bytes32("hook")));
            address hook = Create2.computeAddress(hookSalt, initHash, hookHelper);
            if (uint160(hook) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS) {
                require(hook.code.length == 0, "hook address occupied");
                return (bytes32(salt), HookMiner.computeAddress(hookHelper, uint256(hookSalt), initCode));
            }
            // Discard this candidate's temporary encodings before hashing the next one.
            assembly ("memory-safe") { mstore(0x40, scratch) }
        }
        revert("hook salt search exhausted");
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
        require(_buildId() == env.buildId, "creation build mismatch");
    }

    function _buildId() internal view returns (bytes32) {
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
        return keccak256(abi.encode(creationHashes));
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

    function _checkedFactory(Environment memory env, bytes32 stagedFactoryHash, VennorTypes.PairConfig memory cfg)
        private
        view
        returns (VennorFactory factory)
    {
        _checkEnvironment(env);
        address factoryAddress = vm.computeCreateAddress(env.sender, env.nonce + 3);
        require(factoryAddress.code.length > 0 && factoryAddress.codehash == stagedFactoryHash, "factory code");
        require(
            address(cfg.manager) == env.contracts[0] && cfg.currency0 == env.contracts[1]
                && cfg.currency1 == env.contracts[2]
                && (address(cfg.oracle) == address(0) || address(cfg.oracle) == env.contracts[3]),
            "seed environment"
        );
        factory = VennorFactory(factoryAddress);
        _checkFactory(env, factory);
    }

    function _approveSeed(
        VennorTypes.PairConfig memory cfg,
        VennorTypes.Seed[2] memory seeds,
        address payer,
        address factoryAddress
    ) private {
        uint256 amount0 = seeds[0].amount0 + seeds[1].amount0;
        uint256 amount1 = seeds[0].amount1 + seeds[1].amount1;
        require(
            IERC20(cfg.currency0).balanceOf(payer) >= amount0 && IERC20(cfg.currency1).balanceOf(payer) >= amount1,
            "insufficient seed balances"
        );
        SafeERC20.forceApprove(IERC20(cfg.currency0), factoryAddress, amount0);
        SafeERC20.forceApprove(IERC20(cfg.currency1), factoryAddress, amount1);
    }

    function _checkSeed(
        VennorTypes.Deployment memory deployment,
        VennorTypes.Deployment memory prediction,
        VennorFactory factory,
        VennorTypes.PairConfig memory cfg,
        VennorTypes.Seed[2] memory seeds,
        address payer
    ) private view {
        require(keccak256(abi.encode(deployment)) == keccak256(abi.encode(prediction)), "deployment differs");
        require(
            IERC20(cfg.currency0).allowance(payer, address(factory)) == 0
                && IERC20(cfg.currency1).allowance(payer, address(factory)) == 0,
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
                    && v.policyHash() == deployment.policyHashes[i] && v.bootstrapper() == address(factory)
                    && v.clearinghouse() == address(clearing)
                    && v.oracle() == (address(cfg.oracle) == address(0) ? deployment.hook : address(cfg.oracle)),
                "seed vault identity"
            );
            require(v.balanceOf(seeds[i].receiver) == 1 ether && v.totalSupply() == 1 ether, "seed cohort shares");
        }
    }
}
