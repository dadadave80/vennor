// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {DeployVennor} from "script/DeployVennor.s.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {NativeTestOracle, NativeTestToken} from "test/helpers/NativeFixture.sol";

/// @dev The deploy script accepts a zero pair oracle, which selects the pair's own hook, and still
/// rejects any other oracle than the staged environment's.
contract DeployHookReferencedTest is Test {
    DeployVennor private script;
    DeployVennor.Environment private env;
    address private expectedFactory;

    function setUp() public {
        script = new DeployVennor();
        env.chainId = block.chainid;
        env.sender = makeAddr("staged deployer");
        env.nonce = vm.getNonce(env.sender);
        expectedFactory = vm.computeCreateAddress(env.sender, env.nonce + 3);
        address x = address(new NativeTestToken());
        address y = address(new NativeTestToken());
        env.contracts = [
            deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))),
            x < y ? x : y,
            x < y ? y : x,
            address(new NativeTestOracle())
        ];
        for (uint256 i; i < 4; ++i) env.codeHashes[i] = env.contracts[i].codehash;
        string[7] memory names = [
            "ClearinghouseDeployer.sol:ClearinghouseDeployer",
            "HookDeployer.sol:HookDeployer",
            "VaultDeployer.sol:VaultDeployer",
            "VennorFactory.sol:VennorFactory",
            "VennorHook.sol:VennorHook",
            "StrategyVault.sol:StrategyVault",
            "PairClearinghouse.sol:PairClearinghouse"
        ];
        bytes32[7] memory hashes;
        for (uint256 i; i < 7; ++i) {
            hashes[i] = keccak256(vm.getCode(names[i]));
            if (i < 3) env.helperHashes[i] = deployCode(names[i], abi.encode(expectedFactory)).codehash;
        }
        env.buildId = keccak256(abi.encode(hashes));
        assertEq(script.stage(abi.encode(env)), expectedFactory);
    }

    function _config(address oracle)
        private
        returns (VennorFactory.PairConfig memory cfg, VennorFactory.Seed[2] memory seeds)
    {
        cfg.manager = IPoolManager(env.contracts[0]);
        cfg.currency0 = env.contracts[1];
        cfg.currency1 = env.contracts[2];
        cfg.oracle = IReferenceOracle(oracle);
        cfg.fee = 3000;
        cfg.tickSpacing = 60;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        cfg.curators = [address(0xa), address(0xb)];
        cfg.mandates[0] = VennorTypes.Mandate(
            -1200,
            1200,
            120,
            3600,
            1200,
            29,
            60,
            3600,
            uint64(block.timestamp + 1 days),
            uint64(block.timestamp + 7 days),
            5000,
            0,
            10000,
            100,
            1 ether,
            10
        );
        cfg.mandates[1] = cfg.mandates[0];
        seeds = [
            VennorFactory.Seed(address(0x111), 2 ether, 2 ether), VennorFactory.Seed(address(0x222), 2 ether, 2 ether)
        ];
        NativeTestToken(cfg.currency0).mint(address(this), 4 ether);
        NativeTestToken(cfg.currency1).mint(address(this), 4 ether);
    }

    function test_zeroPairOracleDeploysAHookReferencedPair() public {
        (VennorFactory.PairConfig memory cfg, VennorFactory.Seed[2] memory seeds) = _config(address(0));
        cfg.salt = bytes32(script.run(env, expectedFactory.codehash, cfg, seeds));
        VennorFactory.Deployment memory d = VennorFactory(expectedFactory).predictPair(cfg, seeds, address(this));
        assertTrue(VennorHook(d.hook).isSealed());
        assertEq(VennorHook(d.hook).registeredOracle(), d.hook);
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = StrategyVault(d.vaults[i]);
            assertEq(v.oracle(), d.hook);
            assertEq(v.balanceOf(seeds[i].receiver), 1 ether);
        }
        // The factory keeps its constructor oracle for external-oracle pairs.
        assertEq(address(VennorFactory(expectedFactory).oracle()), env.contracts[3]);
    }

    function test_otherPairOracleIsStillRejectedBeforeApprovals() public {
        (VennorFactory.PairConfig memory cfg, VennorFactory.Seed[2] memory seeds) =
            _config(address(new NativeTestOracle()));
        vm.expectRevert("seed environment");
        script.run(env, expectedFactory.codehash, cfg, seeds);
        assertEq(NativeTestToken(cfg.currency0).allowance(address(this), expectedFactory), 0);
        assertEq(NativeTestToken(cfg.currency1).allowance(address(this), expectedFactory), 0);
    }
}
