// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault} from "./interfaces/IStrategyVault.sol";

uint160 constant VENNOR_HOOK_FLAGS =
    Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG;

/// @notice Pool-level enforcement for exactly two immutable native-position
/// vault owners. Public swaps remain ordinary static-fee v4 swaps.
contract VennorHook is BaseHook {
    using PoolIdLibrary for PoolKey;

    address public immutable initializer;
    bool public isSealed;
    mapping(address => bool) public registeredVault;
    uint256 public vaultCount;
    bytes32 public registeredPoolId;
    address public registeredClearinghouse;
    address public registeredOracle;

    error Unauthorized();
    error RegistrySealed();
    error InvalidRegistry();
    error UnauthorizedVault();
    error InvalidContext();
    error WrongPool();

    event VaultRegistered(address indexed vault, bytes32 indexed poolId);
    event RegistryFinalized(bytes32 indexed poolId);

    constructor(IPoolManager manager, address initializer_) BaseHook(manager) {
        if (address(manager) == address(0) || initializer_ == address(0)) revert InvalidRegistry();
        initializer = initializer_;
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeRemoveLiquidity = true;
    }

    function registerVault(address vault) external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (vault.code.length == 0 || registeredVault[vault] || vaultCount == 2) revert InvalidRegistry();
        IStrategyVault v = IStrategyVault(vault);
        PoolKey memory key = v.poolKey();
        bytes32 id = PoolId.unwrap(key.toId());
        if (
            v.poolManager() != address(poolManager) || address(key.hooks) != address(this) || v.poolId() != id
                || v.curator() == address(0) || v.clearinghouse() == address(0) || key.fee > 1_000_000
                || v.phase() != VennorTypes.Phase.Setup
        ) revert InvalidRegistry();
        if (vaultCount == 0) {
            registeredPoolId = id;
            registeredClearinghouse = v.clearinghouse();
            registeredOracle = v.oracle();
        } else if (
            id != registeredPoolId || v.clearinghouse() != registeredClearinghouse || v.oracle() != registeredOracle
        ) {
            revert InvalidRegistry();
        }
        registeredVault[vault] = true;
        vaultCount++;
        emit VaultRegistered(vault, id);
    }

    function seal() external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (vaultCount != 2) revert InvalidRegistry();
        isSealed = true;
        emit RegistryFinalized(registeredPoolId);
    }

    function _beforeInitialize(address sender, PoolKey calldata key, uint160) internal view override returns (bytes4) {
        if (!isSealed || sender != initializer) revert Unauthorized();
        _checkPool(key);
        return IHooks.beforeInitialize.selector;
    }

    function _beforeAddLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) internal view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta <= 0) revert InvalidContext();
        return IHooks.beforeAddLiquidity.selector;
    }

    function _beforeRemoveLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) internal view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta > 0) revert InvalidContext();
        return IHooks.beforeRemoveLiquidity.selector;
    }

    function _authenticate(address sender, PoolKey calldata key, ModifyLiquidityParams calldata params) private view {
        if (!isSealed || !registeredVault[sender]) revert UnauthorizedVault();
        _checkPool(key);
        VennorTypes.HookContext memory context = IStrategyVault(sender).hookContext();
        if (
            !context.armed || context.sessionId == bytes32(0) || context.mode == VennorTypes.Mode.None
                || context.lower != params.tickLower || context.upper != params.tickUpper
                || context.liquidityDelta != params.liquidityDelta || context.salt != params.salt
                || (context.mode == VennorTypes.Mode.Activate && params.liquidityDelta <= 0)
                || (context.mode == VennorTypes.Mode.Exit && params.liquidityDelta > 0)
        ) revert InvalidContext();
    }

    function _checkPool(PoolKey memory key) private view {
        if (PoolId.unwrap(key.toId()) != registeredPoolId) revert WrongPool();
    }
}
