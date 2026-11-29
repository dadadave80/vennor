// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DeployVennor} from "./DeployVennor.s.sol";
import {VennorFactory} from "../src/VennorFactory.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {VennorDemoOracle, VennorDemoToken} from "../src/demo/UnichainFixtures.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IReferenceOracle} from "../src/interfaces/IStrategyVault.sol";

contract DeployUnichainDemo is DeployVennor {
    address constant MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    bytes32 constant MANAGER_HASH = 0x7c5e10e0bd8580e13b48751e4cd7db6315577488d0f76b20bc6c8bcbe2646dc0;

    function run() external returns (address factory, address hook) {
        require(block.chainid == 1301 && MANAGER.codehash == MANAGER_HASH, "unexpected manager or chain");
        address payer = getDeployer();
        vm.startBroadcast(payer);
        address a = address(new VennorDemoToken("VDA", payer));
        address b = address(new VennorDemoToken("VDB", payer));
        address oracle = address(new VennorDemoOracle());
        vm.stopBroadcast();

        Environment memory env;
        env.chainId = block.chainid;
        env.sender = payer;
        env.nonce = vm.getNonce(payer);
        env.contracts = [MANAGER, a < b ? a : b, a < b ? b : a, oracle];
        for (uint256 i; i < 4; ++i) env.codeHashes[i] = env.contracts[i].codehash;
        factory = vm.computeCreateAddress(payer, env.nonce + 3);
        string[3] memory names = [
            "ClearinghouseDeployer.sol:ClearinghouseDeployer",
            "HookDeployer.sol:HookDeployer",
            "VaultDeployer.sol:VaultDeployer"
        ];
        // Local constructor simulations supply the runtime hashes with the correct immutable factory.
        for (uint256 i; i < 3; ++i) env.helperHashes[i] = deployCode(names[i], abi.encode(factory)).codehash;
        env.buildId = _buildId();
        require(stage(abi.encode(env)) == factory, "staged factory");

        VennorFactory.PairConfig memory cfg;
        cfg.manager = IPoolManager(MANAGER);
        cfg.currency0 = env.contracts[1];
        cfg.currency1 = env.contracts[2];
        cfg.oracle = IReferenceOracle(oracle);
        cfg.curators = [payer, payer];
        cfg.fee = 3000;
        cfg.tickSpacing = 60;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        VennorTypes.Mandate memory policy = VennorTypes.Mandate({
            initialLower: -1200,
            initialUpper: 1200,
            minWidth: 120,
            maxWidth: 3600,
            maxCenterDeviation: 1200,
            maxSpotDeviation: 600,
            minRebalanceInterval: 60,
            oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 30 minutes),
            expiry: uint64(block.timestamp + 30 days),
            maxIdleBps: 5000,
            minBaseValueBps: 0,
            maxBaseValueBps: 10000,
            maxActionCostBps: 100,
            sessionBudgetQuote: 10 ether,
            roundingToleranceQuote: 10
        });
        cfg.mandates = [policy, policy];
        VennorFactory.Seed memory seed = VennorFactory.Seed(payer, 100 ether, 100 ether);
        VennorFactory.Seed[2] memory seeds = [seed, seed];
        cfg.salt = bytes32(run(env, factory.codehash, cfg, seeds));
        hook = VennorFactory(factory).predictPair(cfg, seeds, payer).hook;
    }
}
