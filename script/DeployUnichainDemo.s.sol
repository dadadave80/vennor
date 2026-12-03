// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DeployVennor} from "./DeployVennor.s.sol";
import {VennorFactory} from "../src/VennorFactory.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {VennorDemoOracle, VennorDemoToken} from "../src/demo/UnichainFixtures.sol";
import {DemoFaucet} from "../src/demo/DemoFaucet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {IReferenceOracle} from "src/interfaces/IReferenceOracle.sol";

/// @notice The demo pairs on Unichain Sepolia: a trading pair whose deposits close soon after
/// deployment, and a cohort pair from the same factory that accepts deposits for a year. Each
/// hook is its pair's price reference; the demo oracle is deployed only because the factory
/// constructor requires an oracle with code. A DemoFaucet funded with both tokens serves visitors.
/// `CURATOR_A` and `CURATOR_B` name each vault's curator address and default to the payer.
contract DeployUnichainDemo is DeployVennor {
    address constant MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    bytes32 constant MANAGER_HASH = 0x7c5e10e0bd8580e13b48751e4cd7db6315577488d0f76b20bc6c8bcbe2646dc0;
    /// @dev Minted to the payer, which swaps and settles in `DemoLifecycle`, after the seed.
    uint256 constant SWAPPER_FUNDS = 100 ether;
    /// @dev Each vault of each pair is seeded with this much of both tokens.
    uint256 constant SEED = 10_000 ether;
    uint256 constant FAUCET_FUNDS = 100_000 ether;
    uint256 constant DRIP = 5 ether;

    function run() external returns (address factory, address hook) {
        require(block.chainid == 1301 && MANAGER.codehash == MANAGER_HASH, "unexpected manager or chain");
        address payer = getDeployer();
        address[2] memory curators = [vm.envOr("CURATOR_A", payer), vm.envOr("CURATOR_B", payer)];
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

        VennorTypes.PairConfig memory cfg;
        cfg.manager = IPoolManager(MANAGER);
        cfg.currency0 = env.contracts[1];
        cfg.currency1 = env.contracts[2];
        cfg.oracle = IReferenceOracle(address(0));
        cfg.curators = curators;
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
            depositClose: uint64(block.timestamp + 10 minutes),
            expiry: uint64(block.timestamp + 365 days),
            maxIdleBps: 5000,
            minBaseValueBps: 0,
            maxBaseValueBps: 10000,
            maxActionCostBps: 100,
            // It never refills, and LP withdrawals shrink it pro rata. A settlement at the keeper's floor
            // charges about 0.02, and the keeper signs a 0.025 cap: 96 a day use at most 876 a year.
            sessionBudgetQuote: 1_000 ether,
            roundingToleranceQuote: 10
        });
        cfg.mandates = [policy, policy];
        VennorTypes.Seed memory seed = VennorTypes.Seed(payer, SEED, SEED);
        VennorTypes.Seed[2] memory seeds = [seed, seed];
        vm.startBroadcast(payer);
        VennorDemoToken(a).mint(payer, 4 * SEED);
        VennorDemoToken(b).mint(payer, 4 * SEED);
        vm.stopBroadcast();
        cfg.salt = bytes32(run(env, factory.codehash, cfg, seeds));
        hook = VennorFactory(factory).predictPair(cfg, seeds, payer).hook;

        policy.depositClose = uint64(block.timestamp + 365 days);
        policy.expiry = policy.depositClose + 30 days;
        cfg.mandates = [policy, policy];
        cfg.salt = 0;
        run(env, factory.codehash, cfg, seeds);

        vm.startBroadcast(payer);
        DemoFaucet faucet = new DemoFaucet(
            IERC20(cfg.currency0), IERC20(cfg.currency1), DRIP, DRIP, vm.envOr("FAUCET_ETH_PER_DRIP", uint256(0)), payer
        );
        VennorDemoToken(a).mint(address(faucet), FAUCET_FUNDS);
        VennorDemoToken(b).mint(address(faucet), FAUCET_FUNDS);
        uint256 float = vm.envOr("FAUCET_ETH_FLOAT", uint256(0));
        if (float != 0) payable(address(faucet)).transfer(float);
        VennorDemoToken(a).mint(payer, SWAPPER_FUNDS);
        VennorDemoToken(b).mint(payer, SWAPPER_FUNDS);
        vm.stopBroadcast();
    }
}
