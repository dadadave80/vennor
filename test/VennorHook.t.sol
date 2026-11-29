// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {StrategyVaultFixture} from "./StrategyVault.t.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {VennorHook} from "../src/VennorHook.sol";
import {IStrategyVault} from "../src/interfaces/IStrategyVault.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";

contract VennorHookTest is StrategyVaultFixture {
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
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        IHooks(address(hook)).beforeInitialize(address(this), key, sqrtPrice);
    }

    function test_baseHookGuardsDisabledCallbacksAndRejectsManagerDispatch() public {
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        hook.afterInitialize(address(this), key, sqrtPrice, 0);
        vm.prank(address(manager));
        vm.expectRevert(BaseHook.HookNotImplemented.selector);
        hook.afterInitialize(address(this), key, sqrtPrice, 0);
    }

    function test_registeredVaultStillNeedsExactArmedContext() public {
        ModifyLiquidityParams memory params =
            ModifyLiquidityParams(policy.initialLower, policy.initialUpper, 1, bytes32(0));
        vm.prank(address(manager));
        vm.expectRevert(bytes4(keccak256("InvalidContext()")));
        IHooks(address(hook)).beforeAddLiquidity(address(vaultA), key, params, abi.encode(address(vaultA)));
    }

    function _setContext(VennorTypes.HookContext memory context) private {
        // The vault arms its context only around modifyLiquidity. Pin the getter to test each field in isolation.
        vm.mockCall(address(vaultA), abi.encodeCall(IStrategyVault.hookContext, ()), abi.encode(context));
    }

    function _callback(ModifyLiquidityParams memory params, bool add) private returns (bytes4) {
        vm.prank(address(manager));
        if (add) return hook.beforeAddLiquidity(address(vaultA), key, params, "");
        return hook.beforeRemoveLiquidity(address(vaultA), key, params, "");
    }

    function _matched(VennorTypes.Mode mode, int256 delta)
        private
        returns (VennorTypes.HookContext memory context, ModifyLiquidityParams memory params)
    {
        params = ModifyLiquidityParams(policy.initialLower, policy.initialUpper, delta, bytes32(0));
        context = VennorTypes.HookContext(
            true, mode, bytes32(uint256(1)), params.tickLower, params.tickUpper, delta, params.salt
        );
        _setContext(context);
        bool add = delta > 0;
        assertEq(
            _callback(params, add), add ? IHooks.beforeAddLiquidity.selector : IHooks.beforeRemoveLiquidity.selector
        );
    }

    function test_armedContextChecksBothTicksIndividually() public {
        (, ModifyLiquidityParams memory params) = _matched(VennorTypes.Mode.Rebalance, 2);
        params.tickLower -= key.tickSpacing;
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(params, true);
        params.tickLower = policy.initialLower;
        params.tickUpper += key.tickSpacing;
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(params, true);
    }

    function test_armedContextChecksSaltAndExactLiquidityDelta() public {
        (, ModifyLiquidityParams memory params) = _matched(VennorTypes.Mode.Rebalance, -2);
        params.salt = bytes32(uint256(1));
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(params, false);
        params.salt = bytes32(0);
        params.liquidityDelta = -1;
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(params, false);
    }

    function test_armedFlagSessionAndModeAreEachRequired() public {
        (VennorTypes.HookContext memory c, ModifyLiquidityParams memory p) = _matched(VennorTypes.Mode.Rebalance, 2);
        c.armed = false;
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
        c.armed = true;
        bytes32 session = c.sessionId;
        c.sessionId = bytes32(0);
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
        c.sessionId = session;
        c.mode = VennorTypes.Mode.None;
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
    }

    function test_exitCannotAddAndActivationCannotRemoveOrPoke() public {
        (VennorTypes.HookContext memory c, ModifyLiquidityParams memory p) = _matched(VennorTypes.Mode.Activate, 2);
        c.mode = VennorTypes.Mode.Exit;
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
        (c, p) = _matched(VennorTypes.Mode.Exit, -2);
        c.mode = VennorTypes.Mode.Activate;
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, false);
        (c, p) = _matched(VennorTypes.Mode.Rebalance, 0);
        c.mode = VennorTypes.Mode.Activate;
        _setContext(c);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, false);
    }

    function test_callbackDirectionMatchesArmedDeltaIncludingZero() public {
        (, ModifyLiquidityParams memory p) = _matched(VennorTypes.Mode.Rebalance, 2);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, false);
        (, p) = _matched(VennorTypes.Mode.Rebalance, -2);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
        (, p) = _matched(VennorTypes.Mode.Rebalance, 0);
        vm.expectRevert(VennorHook.InvalidContext.selector);
        _callback(p, true);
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
