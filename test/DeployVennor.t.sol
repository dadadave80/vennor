// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {DeployVennor} from "script/DeployVennor.s.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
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

    function _seedAttempt() private {
        VennorFactory.PairConfig memory cfg;
        cfg.manager = IPoolManager(env.contracts[0]);
        cfg.currency0 = env.contracts[1];
        cfg.currency1 = env.contracts[2];
        cfg.oracle = IReferenceOracle(env.contracts[3]);
        VennorFactory.Seed[2] memory seeds;
        script.seed(abi.encode(env), expectedFactory.codehash, address(this), abi.encode(cfg, seeds));
    }

    function test_templateRunRejectsWrongChainBeforePayerApproval() public {
        env.chainId++;
        VennorFactory.PairConfig memory config;
        VennorFactory.Seed[2] memory seeds;
        bytes memory packet = abi.encode(abi.encode(env), bytes32(0), abi.encode(config, seeds));
        vm.setEnv("VENNOR_DEPLOYMENT_PACKET", vm.toString(packet));
        vm.expectRevert("chain changed");
        script.run();
        assertEq(NativeTestToken(env.contracts[1]).allowance(address(this), expectedFactory), 0);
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
