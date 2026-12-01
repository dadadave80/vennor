// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {OpenedAtBase} from "test/refute/Round4Opening.t.sol";
import {Review3FactoryFixture} from "test/review3/Review3FactoryCap.t.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {IReferenceOracle} from "src/interfaces/IReferenceOracle.sol";
import {IStrategyVault} from "src/interfaces/IStrategyVault.sol";
import {ClearinghouseDeployer} from "src/deploy/ClearinghouseDeployer.sol";
import {HookDeployer} from "src/deploy/HookDeployer.sol";
import {VaultDeployer} from "src/deploy/VaultDeployer.sol";

/// @dev An oracle that forwards to the hook of the pool of whichever vault calls it. It holds no
/// address, so it can be deployed before any factory and serve that factory's own pairs.
contract PoolHookForwarder {
    function read() external view returns (uint256, int24, uint64) {
        return IReferenceOracle(address(IStrategyVault(msg.sender).poolKey().hooks)).read();
    }
}

/// @dev R4-2: the opening rule (4.1) keys on the vault's oracle being the pool's hook by address.
/// The round 4 fixture (hook-referenced, cap 29) with each vault's oracle set to the forwarder:
/// the vaults read exactly the hook's reference, but openFlow does not apply 4.1. The fixture
/// builds the vaults directly, so this proves the clearinghouse check only; the factory side is in
/// Review4ForwarderFactoryTest below.
contract Review4ForwardedHookTest is OpenedAtBase {
    function _reference() internal override returns (IReferenceOracle) {
        return IReferenceOracle(address(new PoolHookForwarder()));
    }

    /// The same pre-opening FlowIntent (validAfter at signing time, before the opening) that
    /// test_Review4_control_aPreOpeningValidAfterIsRefused shows refused with PoolNotOpen on the
    /// hook-referenced pair opens here, and rests at the frozen creation price.
    function test_statedLimit_R4_aForwardedHookOracleSkipsTheOpeningRule() public {
        assertTrue(vault1.oracle() != address(liquidityHook), "the vault's oracle is not the hook");
        _activateBoth();
        _next(61);
        VennorTypes.Intent memory a = _flowIntent(uint64(vm.getBlockTimestamp()));
        bytes memory sig = signFlow(a, MANAGER_KEY_1);
        _next(5);
        _latch();
        _next(120);
        uint48 opened = liquidityHook.openedAt();
        assertGt(opened, 0, "trading opened");
        assertLe(a.validAfter, opened, "validAfter is before the opening");
        (uint256 hookPrice, int24 hookTick,) = liquidityHook.read();
        IReferenceOracle fwd = IReferenceOracle(vault1.oracle());
        vm.prank(address(vault1));
        (uint256 fwdPrice, int24 fwdTick,) = fwd.read();
        assertEq(fwdPrice, hookPrice, "the vault reads the hook's reference");
        assertEq(fwdTick, hookTick);
        assertEq(hookTick, currentTick, "still the creation tick");
        clearing.openFlow(a, sig);
        assertTrue(_flowOpen(), "a pre-opening FlowIntent rests after the opening");
        (,,,, uint256 flowPrice,) = vault1.flow();
        assertEq(flowPrice, hookPrice, "rested at the creation price");
    }
}

/// @dev R4-2, factory side: the real factory accepts the forwarder as its immutable oracle (it has
/// code at construction), treats a pair that names it as an external-oracle pair, and so skips the
/// hook-referenced cap (Amendment 3.1) as well; each vault's oracle reads that pair's own hook.
contract Review4ForwarderFactoryTest is Review3FactoryFixture {
    function test_statedLimit_R4_aFactoryOracleForwardingToThePairsHookSkipsTheCap() public {
        PoolHookForwarder fwd = new PoolHookForwarder();
        bytes memory binding = abi.encode(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 3));
        ClearinghouseDeployer cd = ClearinghouseDeployer(deployCode("ClearinghouseDeployer.sol:ClearinghouseDeployer", binding));
        HookDeployer hd = HookDeployer(deployCode("HookDeployer.sol:HookDeployer", binding));
        VaultDeployer vd = VaultDeployer(deployCode("VaultDeployer.sol:VaultDeployer", binding));
        factory = VennorFactory(
            deployCode(
                "VennorFactory.sol:VennorFactory",
                abi.encode(core, address(coin0), address(coin1), fwd, cd, hd, vd, BUILD_ID)
            )
        );
        hookDeployer = hd;
        coin0.approve(address(factory), type(uint256).max);
        coin1.approve(address(factory), type(uint256).max);

        // as a hook-referenced pair, fee 0.30% with a 600-tick deviation is refused by the cap
        _set(3000, 600, 600);
        _rejected();
        // naming the forwarder, the same mandates are accepted
        cfg.oracle = IReferenceOracle(address(fwd));
        VennorTypes.Deployment memory d = _accepted();
        StrategyVault v = StrategyVault(d.vaults[0]);
        assertEq(v.oracle(), address(fwd));
        assertEq(address(v.poolKey().hooks), d.hook);
        vm.prank(address(v));
        (uint256 p, int24 t, uint64 at) = IReferenceOracle(address(fwd)).read();
        (uint256 hp, int24 ht, uint64 hat) = VennorHook(d.hook).read();
        assertEq(p, hp, "the vault's reference is its own hook's");
        assertEq(t, ht);
        assertEq(at, hat);
        assertGt(p, 0);
    }
}
