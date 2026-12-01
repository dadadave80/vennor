// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DeployVennor} from "./DeployVennor.s.sol";
import {VennorFactory} from "../src/VennorFactory.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {VennorDemoOracle, VennorDemoToken} from "../src/demo/UnichainFixtures.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {IReferenceOracle} from "../src/interfaces/IStrategyVault.sol";

/// @notice The demo pair on Unichain Sepolia. Its hook is its price reference; the demo oracle is
/// deployed only because the factory constructor requires an oracle with code.
contract DeployUnichainDemo is DeployVennor {
    address constant MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    bytes32 constant MANAGER_HASH = 0x7c5e10e0bd8580e13b48751e4cd7db6315577488d0f76b20bc6c8bcbe2646dc0;
    /// @dev Minted to the payer, which swaps and settles in `DemoLifecycle`, after the seed.
    uint256 constant SWAPPER_FUNDS = 100 ether;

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
        cfg.oracle = IReferenceOracle(address(0));
        cfg.curators = [payer, payer];
        cfg.fee = 3000;
        cfg.tickSpacing = 60;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        // The reference moves only while in-range liquidity backs it, so both vaults open in a
        // range around the starting tick.
        int24 start = TickMath.getTickAtSqrtPrice(cfg.initialSqrtPriceX96) / 60 * 60;
        VennorTypes.Mandate memory policy = VennorTypes.Mandate({
            initialLower: start - 1200,
            initialUpper: start + 1200,
            minWidth: 120,
            maxWidth: 3600,
            maxCenterDeviation: 1200,
            // Under one fee width on a hook-referenced pair: fee / 100 - 1 ticks at 0.30%.
            maxSpotDeviation: 29,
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

        vm.startBroadcast(payer);
        VennorDemoToken(a).mint(payer, SWAPPER_FUNDS);
        VennorDemoToken(b).mint(payer, SWAPPER_FUNDS);
        vm.stopBroadcast();
    }
}
