// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {DeployVennor} from "script/DeployVennor.s.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {IReferenceOracle} from "src/interfaces/IReferenceOracle.sol";
import {IStrategyVault} from "src/interfaces/IStrategyVault.sol";
import {NativeTestOracle, NativeTestToken} from "test/helpers/NativeFixture.sol";

contract DeployVennorTest is Test {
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
    }

    function _stage() private returns (address) {
        return script.stage(abi.encode(env));
    }

    function _config() private view returns (VennorTypes.PairConfig memory cfg) {
        cfg.manager = IPoolManager(env.contracts[0]);
        cfg.currency0 = env.contracts[1];
        cfg.currency1 = env.contracts[2];
        cfg.oracle = IReferenceOracle(env.contracts[3]);
    }

    function _seedAttempt() private {
        VennorTypes.Seed[2] memory seeds;
        script.run(env, expectedFactory.codehash, _config(), seeds);
    }

    function test_runMinesFromRequestedSaltAndRejectsRepeatBeforeApprovals() public {
        assertEq(_stage(), expectedFactory);
        VennorTypes.PairConfig memory cfg = _config();
        cfg.tickSpacing = 60;
        cfg.fee = 3000;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        cfg.curators = [address(0xa), address(0xb)];
        cfg.mandates[0] = VennorTypes.Mandate(
            -120,
            120,
            120,
            600,
            120,
            60,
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
        cfg.salt = bytes32(uint256(1) << 128);
        VennorTypes.Seed[2] memory seeds = [
            VennorTypes.Seed(address(0x111), 2 ether, 2 ether), VennorTypes.Seed(address(0x222), 2 ether, 2 ether)
        ];
        NativeTestToken(cfg.currency0).mint(address(this), 10 ether);
        NativeTestToken(cfg.currency1).mint(address(this), 10 ether);

        uint256 mined = script.run(env, expectedFactory.codehash, cfg, seeds);
        assertGe(mined, uint256(cfg.salt));
        cfg.salt = bytes32(mined);
        address hook = VennorFactory(expectedFactory).predictPair(cfg, seeds, address(this)).hook;
        assertTrue(VennorHook(hook).isSealed());

        vm.expectRevert("hook address occupied");
        script.run(env, expectedFactory.codehash, cfg, seeds);
        assertEq(NativeTestToken(cfg.currency0).allowance(address(this), expectedFactory), 0);
        assertEq(NativeTestToken(cfg.currency1).allowance(address(this), expectedFactory), 0);
    }

    function test_runSeedsAPairWhoseVaultsReadTheirHook() public {
        assertEq(_stage(), expectedFactory);
        VennorTypes.PairConfig memory cfg = _config();
        cfg.oracle = IReferenceOracle(address(0));
        cfg.tickSpacing = 60;
        cfg.fee = 3000;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        cfg.curators = [address(0xa), address(0xb)];
        cfg.mandates[0] = VennorTypes.Mandate(
            -120,
            120,
            120,
            600,
            120,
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
        cfg.salt = bytes32(uint256(1) << 128);
        VennorTypes.Seed[2] memory seeds = [
            VennorTypes.Seed(address(0x111), 2 ether, 2 ether), VennorTypes.Seed(address(0x222), 2 ether, 2 ether)
        ];
        NativeTestToken(cfg.currency0).mint(address(this), 10 ether);
        NativeTestToken(cfg.currency1).mint(address(this), 10 ether);

        cfg.salt = bytes32(script.run(env, expectedFactory.codehash, cfg, seeds));
        VennorTypes.Deployment memory d = VennorFactory(expectedFactory).predictPair(cfg, seeds, address(this));
        assertEq(address(VennorFactory(expectedFactory).oracle()), env.contracts[3]);
        for (uint256 i; i < 2; ++i) {
            assertEq(IStrategyVault(d.vaults[i]).oracle(), d.hook);
        }
    }

    function test_stageRejectsUnboundBuildBeforeDeploying() public {
        env.buildId = keccak256("a different artifact set");
        vm.expectRevert("creation build mismatch");
        _stage();
        assertEq(expectedFactory.code.length, 0);
        assertEq(vm.getNonce(env.sender), env.nonce);
    }

    function test_stageRejectsWrongChainAndExternalRuntime() public {
        env.chainId++;
        vm.expectRevert("chain changed");
        _stage();
        env.chainId--;
        env.codeHashes[3] = env.codeHashes[0];
        vm.expectRevert("environment code");
        _stage();
        assertEq(vm.getNonce(env.sender), env.nonce);
    }

    function test_seedRechecksBoundHelperBeforeApprovals() public {
        assertEq(_stage(), expectedFactory);
        env.helperHashes[2] = env.helperHashes[0];
        vm.expectRevert("staged helper identity");
        _seedAttempt();
        assertEq(NativeTestToken(env.contracts[1]).allowance(address(this), expectedFactory), 0);
        assertEq(NativeTestToken(env.contracts[2]).allowance(address(this), expectedFactory), 0);
    }

    function test_seedRejectsDifferentTrustedOracleDespiteCorrectFactoryCodeHash() public {
        assertEq(_stage(), expectedFactory);
        env.contracts[3] = address(new NativeTestOracle());
        env.codeHashes[3] = env.contracts[3].codehash;
        vm.expectRevert("factory configuration");
        _seedAttempt();
    }
}
