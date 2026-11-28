// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {StrategyVaultFixture} from "./StrategyVault.t.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";

contract MandateHookTest is StrategyVaultFixture {
    function test_registrySealsExactlyTwoVaults() public view {
        assertTrue(hook.isSealed());
        assertTrue(hook.registeredVault(address(vaultA)));
        assertTrue(hook.registeredVault(address(vaultB)));
        assertFalse(hook.registeredVault(alice));
    }

    function test_initializerCannotAddThirdVaultAfterSeal() public {
        vm.expectRevert(bytes4(keccak256("RegistrySealed()")));
        hook.registerVault(alice);
    }

    function test_onlyPoolManagerCanCallHooks() public {
        vm.expectRevert(bytes4(keccak256("Unauthorized()")));
        IHooks(address(hook)).beforeInitialize(address(this), key, sqrtPrice);
    }

    function test_registeredVaultStillNeedsExactArmedContext() public {
        ModifyLiquidityParams memory params =
            ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1, bytes32(0));
        vm.prank(address(manager));
        vm.expectRevert(bytes4(keccak256("InvalidContext()")));
        IHooks(address(hook)).beforeAddLiquidity(address(vaultA), key, params, abi.encode(address(vaultA)));
    }

    function test_hookDataCannotAuthorizeUnregisteredSender() public {
        ModifyLiquidityParams memory params =
            ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1, bytes32(0));
        vm.prank(address(manager));
        vm.expectRevert(bytes4(keccak256("UnauthorizedVault()")));
        IHooks(address(hook)).beforeAddLiquidity(alice, key, params, abi.encode(address(vaultA)));
    }

    function test_directPeripheryCannotInstallNativePositionUsingSpoofedHookData() public {
        manager.initialize(key, sqrtPrice);
        PoolModifyLiquidityTest router = new PoolModifyLiquidityTest(manager);
        asset0.approve(address(router), type(uint256).max);
        asset1.approve(address(router), type(uint256).max);
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                IHooks.beforeAddLiquidity.selector,
                abi.encodeWithSelector(bytes4(keccak256("UnauthorizedVault()"))),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
        router.modifyLiquidity(
            key,
            ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1e10, bytes32(0)),
            abi.encode(address(vaultA))
        );
    }

    function test_onlyRegisteredPoolCanUseVaultContext() public {
        key.fee = 500;
        vm.prank(address(manager));
        vm.expectRevert(bytes4(keccak256("WrongPool()")));
        IHooks(address(hook))
            .beforeAddLiquidity(
                address(vaultA), key, ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1, bytes32(0)), ""
            );
    }
}
