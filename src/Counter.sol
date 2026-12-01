// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";

// External: Uniswap
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IPoolManager, SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";

/// @title Counter
/// @notice Uniswap v4 example hook that counts callbacks for each pool.
contract Counter is BaseHook {
    using PoolIdLibrary for PoolKey;

    // NOTE: ---------------------------------------------------------
    // state variables should typically be unique to a pool
    // a single hook contract should be able to service multiple pools
    // ---------------------------------------------------------------

    mapping(PoolId _poolId => uint256 count_) public beforeSwapCount;
    mapping(PoolId _poolId => uint256 count_) public afterSwapCount;

    mapping(PoolId _poolId => uint256 count_) public beforeAddLiquidityCount;
    mapping(PoolId _poolId => uint256 count_) public beforeRemoveLiquidityCount;

    /// @param _poolManager Pool manager that invokes this hook.
    constructor(IPoolManager _poolManager) BaseHook(_poolManager) {}

    /// @notice Enables swap and liquidity callbacks used by the per-pool counters.
    /// @return permissions_ Flags that the hook address must encode.
    function getHookPermissions() public pure override returns (Hooks.Permissions memory permissions_) {
        return Hooks.Permissions({
            beforeInitialize: false,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: true,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: true,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    // -----------------------------------------------
    // NOTE: see IHooks.sol for function documentation
    // -----------------------------------------------

    function _beforeSwap(address _sender, PoolKey calldata _key, SwapParams calldata _params, bytes calldata _hookData)
        internal
        override
        returns (bytes4 selector_, BeforeSwapDelta delta_, uint24 lpFeeOverride_)
    {
        beforeSwapCount[_key.toId()]++;
        return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(address _sender, PoolKey calldata _key, SwapParams calldata _params, BalanceDelta _delta, bytes calldata _hookData)
        internal
        override
        returns (bytes4 selector_, int128 unspecifiedDelta_)
    {
        afterSwapCount[_key.toId()]++;
        return (BaseHook.afterSwap.selector, 0);
    }

    function _beforeAddLiquidity(address _sender, PoolKey calldata _key, ModifyLiquidityParams calldata _params, bytes calldata _hookData)
        internal
        override
        returns (bytes4 selector_)
    {
        beforeAddLiquidityCount[_key.toId()]++;
        return BaseHook.beforeAddLiquidity.selector;
    }

    function _beforeRemoveLiquidity(address _sender, PoolKey calldata _key, ModifyLiquidityParams calldata _params, bytes calldata _hookData)
        internal
        override
        returns (bytes4 selector_)
    {
        beforeRemoveLiquidityCount[_key.toId()]++;
        return BaseHook.beforeRemoveLiquidity.selector;
    }
}
