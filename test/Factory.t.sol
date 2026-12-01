// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseTest} from "./utils/BaseTest.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {ClearinghouseDeployer} from "src/deploy/ClearinghouseDeployer.sol";
import {HookDeployer} from "src/deploy/HookDeployer.sol";
import {VaultDeployer} from "src/deploy/VaultDeployer.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {NativeTestToken, NativeTestOracle} from "test/helpers/NativeFixture.sol";

contract FactoryTest is BaseTest {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    bytes32 constant BUILD_ID = keccak256("Vennor factory fixture");
    uint24 constant CAP_DIVISOR = 100;
    IPoolManager core;
    NativeTestToken coin0;
    NativeTestToken coin1;
    NativeTestOracle oracle;
    ClearinghouseDeployer clearingDeployer;
    HookDeployer hookDeployer;
    VaultDeployer vaultDeployer;
    VennorFactory factory;
    VennorFactory.PairConfig cfg;
    VennorFactory.Seed[2] seeds;
    VennorFactory.Deployment prediction;

    function setUp() public {
        vm.warp(1_800_000_000);
        deployPoolManager();
        core = poolManager;
        NativeTestToken x = new NativeTestToken();
        NativeTestToken y = new NativeTestToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        oracle = new NativeTestOracle();
        bytes memory binding = abi.encode(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 3));
        clearingDeployer = ClearinghouseDeployer(deployCode("ClearinghouseDeployer.sol:ClearinghouseDeployer", binding));
        hookDeployer = HookDeployer(deployCode("HookDeployer.sol:HookDeployer", binding));
        vaultDeployer = VaultDeployer(deployCode("VaultDeployer.sol:VaultDeployer", binding));
        factory = VennorFactory(deployCode("VennorFactory.sol:VennorFactory", factoryArguments()));

        cfg.manager = core;
        cfg.currency0 = address(coin0);
        cfg.currency1 = address(coin1);
        cfg.oracle = oracle;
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
        cfg.mandates[1].sessionBudgetQuote = 2 ether;
        seeds[0] = VennorFactory.Seed(address(0x111), 10 ether, 12 ether);
        seeds[1] = VennorFactory.Seed(address(0x222), 24 ether, 20 ether);
        cfg.salt = mineSalt(cfg, seeds);
        prediction = factory.predictPair(cfg, seeds, address(this));
        coin0.mint(address(this), 100 ether);
        coin1.mint(address(this), 100 ether);
        coin0.approve(address(factory), 34 ether);
        coin1.approve(address(factory), 32 ether);
    }

    function factoryArguments() private view returns (bytes memory) {
        return abi.encode(
            core, address(coin0), address(coin1), oracle, clearingDeployer, hookDeployer, vaultDeployer, BUILD_ID
        );
    }

    function mineSalt(VennorFactory.PairConfig memory config, VennorFactory.Seed[2] memory seed)
        private
        view
        returns (bytes32)
    {
        bytes32 creationHash =
            keccak256(bytes.concat(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(core, factory)));
        address deployer = address(hookDeployer);
        uint256 start;
        assembly ("memory-safe") { start := mload(0x40) }
        for (uint256 n; n < 250_000; ++n) {
            config.salt = bytes32(n);
            bytes32 id = keccak256(
                abi.encode(bytes32("Vennor-v1"), block.chainid, address(factory), address(this), config, seed, BUILD_ID)
            );
            address hook = Create2.computeAddress(keccak256(abi.encode(id, bytes32("hook"))), creationHash, deployer);
            if ((uint160(hook) & Hooks.ALL_HOOK_MASK) == VENNOR_HOOK_FLAGS) return config.salt;
            // Each probe only produces temporary static encodings. Reuse the scratch space.
            assembly ("memory-safe") { mstore(0x40, start) }
        }
        revert("No valid fixture hook salt");
    }

    function keyFor(address hook) private view returns (PoolKey memory) {
        return
            PoolKey(
                Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), cfg.fee, cfg.tickSpacing, IHooks(hook)
            );
    }

    function test_predictionMatchesComponentsRegistryPoolAndReceivers() public {
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        VennorFactory.Deployment memory p = prediction;
        assertEq(keccak256(abi.encode(d)), keccak256(abi.encode(p)));
        assertEq(
            d.deploymentId,
            keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, factory, address(this), cfg, seeds, BUILD_ID))
        );
        assertEq(uint160(d.hook) & Hooks.ALL_HOOK_MASK, VENNOR_HOOK_FLAGS);
        assertEq(PoolId.unwrap(keyFor(d.hook).toId()), d.poolId);
        (uint160 sqrtPrice,,,) = core.getSlot0(PoolId.wrap(d.poolId));
        assertEq(sqrtPrice, cfg.initialSqrtPriceX96);
        PairClearinghouse clearing = PairClearinghouse(d.clearinghouse);
        VennorHook hook = VennorHook(d.hook);
        assertEq(address(clearing.poolManager()), address(core));
        assertEq(clearing.bootstrapper(), address(factory));
        assertEq(clearing.vaultA(), d.vaults[0]);
        assertEq(clearing.vaultB(), d.vaults[1]);
        assertEq(hook.initializer(), address(factory));
        assertTrue(hook.isSealed());
        assertEq(hook.vaultCount(), 2);
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = StrategyVault(d.vaults[i]);
            assertEq(v.bootstrapper(), address(factory));
            assertEq(v.clearinghouse(), address(clearing));
            assertEq(v.curator(), cfg.curators[i]);
            assertEq(v.oracle(), address(oracle));
            assertEq(v.policyHash(), keccak256(abi.encode(cfg.mandates[i])));
            assertEq(d.policyHashes[i], v.policyHash());
            assertEq(v.poolId(), d.poolId);
            assertTrue(hook.registeredVault(address(v)));
            assertEq(uint8(v.phase()), uint8(VennorTypes.Phase.Setup));
            assertEq(v.totalSupply(), 1 ether);
            assertEq(v.balanceOf(seeds[i].receiver), 1 ether);
            assertEq(coin0.allowance(address(factory), address(v)), 0);
            assertEq(coin1.allowance(address(factory), address(v)), 0);
            assertEq(coin0.balanceOf(address(v)), seeds[i].amount0);
            assertEq(coin1.balanceOf(address(v)), seeds[i].amount1);
        }
        assertEq(coin0.balanceOf(address(this)), 66 ether);
        assertEq(coin1.balanceOf(address(this)), 68 ether);
        assertEq(coin0.balanceOf(address(factory)), 0);
        assertEq(coin1.balanceOf(address(factory)), 0);
        vm.expectRevert(VennorFactory.PairAlreadyCreated.selector);
        factory.createPair(cfg, seeds);
    }

    function test_preexistingFactoryDonationCannotBlockOrSubsidizeCreation() public {
        coin0.mint(address(factory), 57 ether);
        coin1.mint(address(factory), 83 ether);
        factory.createPair(cfg, seeds);
        assertEq(coin0.balanceOf(address(factory)), 57 ether);
        assertEq(coin1.balanceOf(address(factory)), 83 ether);
        assertEq(coin0.balanceOf(address(this)), 66 ether);
        assertEq(coin1.balanceOf(address(this)), 68 ether);
    }

    function test_predictedVaultDonationBelongsToSeedReceiver() public {
        address recipient = seeds[1].receiver;
        coin0.mint(prediction.vaults[1], 7);
        coin1.mint(prediction.vaults[1], 13);
        vm.expectEmit(true, true, false, true, address(factory));
        emit VennorFactory.VaultSeeded(prediction.vaults[1], recipient, seeds[1].amount0, seeds[1].amount1, 7, 13);
        factory.createPair(cfg, seeds);
        StrategyVault v = StrategyVault(prediction.vaults[1]);
        uint256 shares = v.balanceOf(recipient);
        vm.prank(recipient);
        v.exit(shares, recipient, seeds[1].amount0 + 7, seeds[1].amount1 + 13);
        assertEq(coin0.balanceOf(recipient), seeds[1].amount0 + 7);
        assertEq(coin1.balanceOf(recipient), seeds[1].amount1 + 13);
        assertEq(coin0.balanceOf(prediction.vaults[0]), seeds[0].amount0);
        assertEq(coin1.balanceOf(prediction.vaults[0]), seeds[0].amount1);
    }

    function test_lateFundingFailureRollsBackAllCreatesTransfersAndPool() public {
        coin0.mint(address(factory), 3);
        coin1.approve(address(factory), 0);
        vm.expectRevert(
            abi.encodeWithSignature(
                "ERC20InsufficientAllowance(address,uint256,uint256)", address(factory), 0, 32 ether
            )
        );
        factory.createPair(cfg, seeds);
        assertEq(prediction.clearinghouse.code.length, 0);
        assertEq(prediction.hook.code.length, 0);
        assertEq(prediction.vaults[0].code.length, 0);
        assertEq(prediction.vaults[1].code.length, 0);
        (uint160 sqrtPrice,,,) = core.getSlot0(PoolId.wrap(prediction.poolId));
        assertEq(sqrtPrice, 0);
        assertEq(coin0.balanceOf(address(factory)), 3);
        assertEq(coin0.balanceOf(address(this)), 100 ether);
        assertEq(coin0.allowance(address(this), address(factory)), 34 ether);
        coin1.approve(address(factory), 32 ether);
        assertEq(factory.createPair(cfg, seeds).deploymentId, prediction.deploymentId);
    }

    function test_secondSeedFailureRollsBackFirstSeedAndPreservesDonations() public {
        coin0.mint(address(factory), 123);
        coin1.mint(prediction.vaults[0], 456);
        bytes memory rejected = abi.encodeWithSignature("FixtureRejectsTransfer()");
        vm.mockCallRevert(
            address(coin1),
            abi.encodeWithSelector(
                coin1.transferFrom.selector, address(factory), prediction.vaults[1], seeds[1].amount1
            ),
            rejected
        );
        vm.expectRevert(rejected);
        factory.createPair(cfg, seeds);
        assertEq(prediction.vaults[0].code.length, 0);
        assertEq(prediction.vaults[1].code.length, 0);
        assertEq(coin0.balanceOf(prediction.vaults[0]), 0);
        assertEq(coin1.balanceOf(prediction.vaults[0]), 456);
        assertEq(coin0.balanceOf(prediction.vaults[1]), 0);
        assertEq(coin1.balanceOf(prediction.vaults[1]), 0);
        assertEq(coin0.balanceOf(address(factory)), 123);
        assertEq(coin1.balanceOf(address(factory)), 0);
        assertEq(coin0.balanceOf(address(this)), 100 ether);
        assertEq(coin1.balanceOf(address(this)), 100 ether);
        assertEq(coin0.allowance(address(this), address(factory)), 34 ether);
        assertEq(coin1.allowance(address(this), address(factory)), 32 ether);
        (uint160 sqrtPrice,,,) = core.getSlot0(PoolId.wrap(prediction.poolId));
        assertEq(sqrtPrice, 0);
        vm.clearMockedCalls();
        assertEq(factory.createPair(cfg, seeds).deploymentId, prediction.deploymentId);
        assertEq(coin1.balanceOf(prediction.vaults[0]), seeds[0].amount1 + 456);
        assertEq(StrategyVault(prediction.vaults[0]).balanceOf(seeds[0].receiver), 1 ether);
        assertEq(StrategyVault(prediction.vaults[1]).balanceOf(seeds[1].receiver), 1 ether);
    }

    function test_environmentIsImmutable() public {
        assertEq(address(factory.manager()), address(core));
        assertEq(factory.currency0(), address(coin0));
        assertEq(factory.currency1(), address(coin1));
        assertEq(address(factory.oracle()), address(oracle));
        assertEq(address(factory.clearinghouseDeployer()), address(clearingDeployer));
        assertEq(address(factory.hookDeployer()), address(hookDeployer));
        assertEq(address(factory.vaultDeployer()), address(vaultDeployer));
        assertEq(factory.buildId(), BUILD_ID);
        cfg.manager = IPoolManager(address(oracle));
        rejectConfig();
        cfg.manager = core;
        cfg.oracle = IReferenceOracle(address(core));
        rejectConfig();
        cfg.oracle = oracle;
        cfg.currency0 = address(coin1);
        rejectConfig();
        cfg.currency0 = address(coin0);
        cfg.currency1 = address(coin0);
        rejectConfig();
        assertEq(coin0.balanceOf(address(this)), 100 ether);
    }

    function test_zeroOracleWiresTheHookIntoBothVaults() public {
        cfg.oracle = IReferenceOracle(address(0));
        cfg.mandates[0].maxSpotDeviation = int24(uint24(cfg.fee / CAP_DIVISOR)) - 1;
        cfg.mandates[1].maxSpotDeviation = cfg.mandates[0].maxSpotDeviation;
        cfg.salt = mineSalt(cfg, seeds);
        VennorFactory.Deployment memory p = factory.predictPair(cfg, seeds, address(this));
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        assertEq(keccak256(abi.encode(d)), keccak256(abi.encode(p)));
        VennorHook hook = VennorHook(d.hook);
        assertEq(hook.registeredOracle(), d.hook);
        assertEq(hook.vaultCount(), 2);
        assertTrue(hook.isSealed());
        for (uint256 i; i < 2; ++i) {
            assertEq(StrategyVault(d.vaults[i]).oracle(), d.hook);
            assertTrue(hook.registeredVault(d.vaults[i]));
        }
        assertEq(address(factory.oracle()), address(oracle), "the factory's own oracle is untouched");
    }

    /// @dev Amendment 3.1: on a hook-referenced pair neither mandate may let a rebalance install
    /// further from the reference than the displacement cap, fee / CAP_DIVISOR - 1 ticks.
    function test_hookReferencedPairCapsTheSpotDeviation() public {
        cfg.oracle = IReferenceOracle(address(0));
        int24 cap = int24(uint24(cfg.fee / CAP_DIVISOR)) - 1;
        for (uint256 i; i < 2; ++i) {
            cfg.mandates[i].maxSpotDeviation = cap + 1;
            vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
            factory.predictPair(cfg, seeds, address(this));
            rejectConfig();
            cfg.mandates[i].maxSpotDeviation = cap;
        }
        cfg.salt = mineSalt(cfg, seeds);
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        assertEq(StrategyVault(d.vaults[0]).mandate().maxSpotDeviation, cap);
        assertEq(StrategyVault(d.vaults[1]).mandate().maxSpotDeviation, cap);
        assertEq(StrategyVault(d.vaults[0]).oracle(), d.hook);
    }

    /// @dev On an external-oracle pair maxSpotDeviation keeps its meaning and is not capped.
    function test_externalOraclePairIsNotCapped() public {
        cfg.mandates[0].maxSpotDeviation = 600;
        cfg.mandates[1].maxSpotDeviation = 600;
        cfg.salt = mineSalt(cfg, seeds);
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        assertEq(StrategyVault(d.vaults[0]).mandate().maxSpotDeviation, 600);
        assertEq(StrategyVault(d.vaults[1]).mandate().maxSpotDeviation, 600);
        assertEq(StrategyVault(d.vaults[1]).oracle(), address(oracle));
    }

    function test_foreignOracleRejected() public {
        cfg.oracle = IReferenceOracle(address(core));
        rejectConfig();
        cfg.oracle = IReferenceOracle(address(new NativeTestOracle()));
        rejectConfig();
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.predictPair(cfg, seeds, address(this));
    }

    function rejectConfig() private {
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.createPair(cfg, seeds);
    }

    function test_invalidSeedAndHookBits() public {
        VennorFactory.Seed[2] memory invalid = seeds;
        invalid[1].receiver = address(0);
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.createPair(cfg, invalid);
        invalid[1] = seeds[1];
        invalid[0].amount1 = 0;
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.createPair(cfg, invalid);
        cfg.salt = bytes32(uint256(cfg.salt) + 1);
        while ((uint160(factory.predictPair(cfg, seeds, address(this)).hook) & Hooks.ALL_HOOK_MASK) == VENNOR_HOOK_FLAGS) {
            cfg.salt = bytes32(uint256(cfg.salt) + 1);
        }
        vm.expectRevert(VennorFactory.InvalidHookSalt.selector);
        factory.createPair(cfg, seeds);
    }

    function test_predictionBindsConfigurationPayerAndBothSeeds() public view {
        bytes32 id = prediction.deploymentId;
        assertNotEq(factory.predictPair(cfg, seeds, address(0x123)).deploymentId, id);
        VennorFactory.PairConfig memory changed = cfg;
        changed.mandates[1].maxIdleBps++;
        assertNotEq(factory.predictPair(changed, seeds, address(this)).deploymentId, id);
        VennorFactory.Seed[2] memory different = seeds;
        different[0].amount0++;
        assertNotEq(factory.predictPair(cfg, different, address(this)).deploymentId, id);
        different = seeds;
        different[1].receiver = address(0xcafe);
        assertNotEq(factory.predictPair(cfg, different, address(this)).deploymentId, id);
    }

    function test_rejectsWrongHelperBindingAndDirectHelperDeployment() public {
        assertEq(vaultDeployer.factory(), address(factory));
        assertEq(clearingDeployer.factory(), address(factory));
        assertEq(hookDeployer.factory(), address(factory));
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        new VennorFactory(
            core, address(coin0), address(coin1), oracle, clearingDeployer, hookDeployer, vaultDeployer, BUILD_ID
        );
        vm.expectRevert(FactoryBound.OnlyFactory.selector);
        clearingDeployer.deploy(bytes32(0), core);
        vm.expectRevert(FactoryBound.OnlyFactory.selector);
        hookDeployer.deploy(bytes32(0), core);
        vm.expectRevert(FactoryBound.OnlyFactory.selector);
        vaultDeployer.deploy(
            bytes32(0),
            core,
            keyFor(prediction.hook),
            cfg.curators[0],
            prediction.clearinghouse,
            oracle,
            cfg.mandates[0]
        );
    }

    function test_firstDepositRequiresBoundFactory() public {
        bytes32 id = prediction.deploymentId;
        PoolKey memory key = keyFor(prediction.hook);
        vm.startPrank(address(factory));
        PairClearinghouse clearing = clearingDeployer.deploy(keccak256(abi.encode(id, bytes32("clearinghouse"))), core);
        VennorHook hook = hookDeployer.deploy(keccak256(abi.encode(id, bytes32("hook"))), core);
        StrategyVault a = vaultDeployer.deploy(
            keccak256(abi.encode(id, bytes32("vaultA"))),
            core,
            key,
            cfg.curators[0],
            address(clearing),
            oracle,
            cfg.mandates[0]
        );
        StrategyVault b = vaultDeployer.deploy(
            keccak256(abi.encode(id, bytes32("vaultB"))),
            core,
            key,
            cfg.curators[1],
            address(clearing),
            oracle,
            cfg.mandates[1]
        );
        hook.registerVault(address(a));
        hook.registerVault(address(b));
        hook.seal();
        vm.stopPrank();
        vm.expectRevert(StrategyVault.Unauthorized.selector);
        a.deposit(seeds[0].amount0, seeds[0].amount1, 1 ether, seeds[0].receiver);
        assertEq(a.totalSupply(), 0);
    }

    function test_zeroBootstrapperConstructorsReject() public {
        vm.expectRevert(PairClearinghouse.InvalidPair.selector);
        new PairClearinghouse(core, address(0));
        vm.expectRevert(StrategyVault.InvalidConfiguration.selector);
        new StrategyVault(
            core,
            keyFor(prediction.hook),
            cfg.curators[0],
            prediction.clearinghouse,
            oracle,
            cfg.mandates[0],
            address(0)
        );
    }

    function test_deployedCodeAndFullInitcodeFitOrdinaryEVM() public {
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        assertSize(address(factory), "VennorFactory.sol:VennorFactory", factoryArguments());
        bytes memory helperArgs = abi.encode(factory);
        assertSize(address(clearingDeployer), "ClearinghouseDeployer.sol:ClearinghouseDeployer", helperArgs);
        assertSize(address(hookDeployer), "HookDeployer.sol:HookDeployer", helperArgs);
        assertSize(address(vaultDeployer), "VaultDeployer.sol:VaultDeployer", helperArgs);
        bytes memory childArgs = abi.encode(core, factory);
        assertSize(d.hook, "VennorHook.sol:VennorHook", childArgs);
        assertSize(d.clearinghouse, "PairClearinghouse.sol:PairClearinghouse", childArgs);
        for (uint256 i; i < 2; ++i) {
            assertSize(
                d.vaults[i],
                "StrategyVault.sol:StrategyVault",
                abi.encode(core, keyFor(d.hook), cfg.curators[i], d.clearinghouse, oracle, cfg.mandates[i], factory)
            );
        }
    }

    function assertSize(address deployed, string memory artifact, bytes memory arguments) private view {
        assertGt(deployed.code.length, 0);
        assertLe(deployed.code.length, 24_576);
        assertLe(vm.getCode(artifact).length + arguments.length, 49_152);
    }
}
