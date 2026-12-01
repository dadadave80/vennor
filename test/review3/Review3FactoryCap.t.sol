// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseTest} from "test/utils/BaseTest.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {ClearinghouseDeployer} from "src/deploy/ClearinghouseDeployer.sol";
import {HookDeployer} from "src/deploy/HookDeployer.sol";
import {VaultDeployer} from "src/deploy/VaultDeployer.sol";
import {NativeTestToken, NativeTestOracle} from "test/helpers/NativeFixture.sol";

/// @dev The real factory with its three deployers, shared by the cap edges below and by
/// test/refute/RefuteRound3Review.t.sol.
abstract contract Review3FactoryFixture is BaseTest {
    bytes32 constant BUILD_ID = keccak256("Vennor review factory");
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
        factory = VennorFactory(
            deployCode(
                "VennorFactory.sol:VennorFactory",
                abi.encode(core, address(coin0), address(coin1), oracle, clearingDeployer, hookDeployer, vaultDeployer, BUILD_ID)
            )
        );
        cfg.manager = core;
        cfg.currency0 = address(coin0);
        cfg.currency1 = address(coin1);
        cfg.oracle = IReferenceOracle(address(0));
        cfg.tickSpacing = 60;
        cfg.fee = 3000;
        cfg.initialSqrtPriceX96 = uint160(1) << 96;
        cfg.curators = [address(0xa), address(0xb)];
        cfg.mandates[0] = VennorTypes.Mandate(
            -120, 120, 120, 600, 120, 29, 60, 3600,
            uint64(block.timestamp + 1 days), uint64(block.timestamp + 7 days),
            5000, 0, 10000, 100, 1 ether, 10
        );
        cfg.mandates[1] = cfg.mandates[0];
        seeds[0] = VennorFactory.Seed(address(0x111), 10 ether, 12 ether);
        seeds[1] = VennorFactory.Seed(address(0x222), 24 ether, 20 ether);
        coin0.mint(address(this), 1000 ether);
        coin1.mint(address(this), 1000 ether);
        coin0.approve(address(factory), type(uint256).max);
        coin1.approve(address(factory), type(uint256).max);
    }

    function _mine() internal {
        bytes32 creationHash = keccak256(bytes.concat(vm.getCode("VennorHook.sol:VennorHook"), abi.encode(core, factory)));
        VennorFactory.PairConfig memory config = cfg;
        VennorFactory.Seed[2] memory seed = seeds;
        uint256 start;
        assembly ("memory-safe") { start := mload(0x40) }
        for (uint256 n; n < 250_000; ++n) {
            config.salt = bytes32(n);
            bytes32 id = keccak256(
                abi.encode(bytes32("Vennor-v1"), block.chainid, address(factory), address(this), config, seed, BUILD_ID)
            );
            address hook = Create2.computeAddress(keccak256(abi.encode(id, bytes32("hook"))), creationHash, address(hookDeployer));
            if ((uint160(hook) & Hooks.ALL_HOOK_MASK) == VENNOR_HOOK_FLAGS) {
                cfg.salt = config.salt;
                return;
            }
            assembly ("memory-safe") { mstore(0x40, start) }
        }
        revert("no salt");
    }

    function _set(uint24 fee, int24 dev0, int24 dev1) internal {
        cfg.fee = fee;
        cfg.mandates[0].maxSpotDeviation = dev0;
        cfg.mandates[1].maxSpotDeviation = dev1;
    }

    function _rejected() internal {
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.predictPair(cfg, seeds, address(this));
        vm.expectRevert(VennorFactory.InvalidConfiguration.selector);
        factory.createPair(cfg, seeds);
    }

    function _accepted() internal returns (VennorFactory.Deployment memory d) {
        _mine();
        VennorFactory.Deployment memory p = factory.predictPair(cfg, seeds, address(this));
        d = factory.createPair(cfg, seeds);
        assertEq(keccak256(abi.encode(d)), keccak256(abi.encode(p)), "prediction matches creation");
        address expected = address(cfg.oracle) == address(0) ? d.hook : address(cfg.oracle);
        assertEq(StrategyVault(d.vaults[0]).oracle(), expected);
    }
}

/// @dev Item 5: the factory's displacement cap on hook-referenced pairs (Amendment 3.1): fee >= 100
/// and maxSpotDeviation <= fee / 100 - 1, at its integer edges, through the real factory.
contract Review3FactoryCapTest is Review3FactoryFixture {
    function test_Review3_capIntegerEdges() public {
        // below one tick of fee: no hook-referenced pair at any deviation
        _set(0, 0, 0);
        _rejected();
        _set(99, 0, 0);
        _rejected();
        // fee 100 to 199: cap 0
        _set(100, 1, 0);
        _rejected();
        _set(100, 0, 1);
        _rejected();
        _set(199, 1, 0);
        _rejected();
        // fee 200: cap 1; fee 3000: cap 29; fee 1,000,000: cap 9,999
        _set(200, 2, 1);
        _rejected();
        _set(3000, 30, 29);
        _rejected();
        _set(1_000_000, 10_000, 0);
        _rejected();
        // the dynamic-fee flag is refused by the fee bound before the cap is read
        _set(LPFeeLibrary.DYNAMIC_FEE_FLAG, 0, 0);
        _rejected();
        _set(LPFeeLibrary.DYNAMIC_FEE_FLAG | 3000, 0, 0);
        _rejected();
        // an external-oracle pair at fee 0 and any deviation is untouched by the cap
        cfg.oracle = oracle;
        _set(0, 600, 600);
        uint256 snap = vm.snapshotState();
        _accepted();
        vm.revertToState(snap);
        cfg.oracle = IReferenceOracle(address(0));

        _set(100, 0, 0);
        snap = vm.snapshotState();
        _accepted();
        vm.revertToState(snap);
        _set(200, 1, 1);
        snap = vm.snapshotState();
        _accepted();
        vm.revertToState(snap);
        _set(1_000_000, 9_999, 9_999);
        snap = vm.snapshotState();
        _accepted();
        vm.revertToState(snap);
    }
}
