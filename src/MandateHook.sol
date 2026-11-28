// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {MandateTypes} from "./MandateTypes.sol";
import {IStrategyVault} from "./interfaces/IStrategyVault.sol";

/// @notice Pool-level enforcement for exactly two immutable native-position
/// vault owners. Public swaps remain ordinary static-fee v4 swaps.
contract MandateHook is IHooks {
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable poolManager;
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
    error UnexpectedCallback();

    event VaultRegistered(address indexed vault, bytes32 indexed poolId);
    event RegistryFinalized(bytes32 indexed poolId);

    constructor(IPoolManager manager, address initializer_) {
        if (address(manager) == address(0) || initializer_ == address(0)) revert InvalidRegistry();
        poolManager = manager;
        initializer = initializer_;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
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
                || v.phase() != MandateTypes.Phase.Setup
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

    function beforeInitialize(address sender, PoolKey calldata key, uint160) external view override returns (bytes4) {
        _onlyPoolManager();
        if (!isSealed || sender != initializer) revert Unauthorized();
        _checkPool(key);
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) external view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta <= 0) revert InvalidContext();
        return IHooks.beforeAddLiquidity.selector;
    }

    function beforeRemoveLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) external view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta > 0) revert InvalidContext();
        return IHooks.beforeRemoveLiquidity.selector;
    }

    function _authenticate(address sender, PoolKey calldata key, ModifyLiquidityParams calldata params) private view {
        _onlyPoolManager();
        if (!isSealed || !registeredVault[sender]) revert UnauthorizedVault();
        _checkPool(key);
        MandateTypes.HookContext memory context = IStrategyVault(sender).hookContext();
        if (
            !context.armed || context.sessionId == bytes32(0) || context.mode == MandateTypes.Mode.None
                || context.lower != params.tickLower || context.upper != params.tickUpper
                || context.liquidityDelta != params.liquidityDelta || context.salt != params.salt
                || (context.mode == MandateTypes.Mode.Activate && params.liquidityDelta <= 0)
                || (context.mode == MandateTypes.Mode.Exit && params.liquidityDelta > 0)
        ) revert InvalidContext();
    }

    function _onlyPoolManager() private view {
        if (msg.sender != address(poolManager)) revert Unauthorized();
    }

    function _checkPool(PoolKey memory key) private view {
        if (PoolId.unwrap(key.toId()) != registeredPoolId) revert WrongPool();
    }

    // Disabled hook permissions are deliberately not alternate entry points.
    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) {
        revert UnexpectedCallback();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure override returns (bytes4, BalanceDelta) {
        revert UnexpectedCallback();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure override returns (bytes4, BalanceDelta) {
        revert UnexpectedCallback();
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        revert UnexpectedCallback();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        override
        returns (bytes4, int128)
    {
        revert UnexpectedCallback();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert UnexpectedCallback();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert UnexpectedCallback();
    }
}
