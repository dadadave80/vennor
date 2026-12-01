// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {VennorTypes} from "../VennorTypes.sol";

interface IReferenceOracle {
    /// @notice Returns quote atomic units per base atomic unit scaled by 1e18,
    /// the corresponding v4 tick, and a Unix-seconds observation timestamp.
    /// @dev The vault checks tick/price coherence with outward integer rounding.
    /// Tick bands whose lower price rounds to zero at this precision, and the
    /// terminal MAX_TICK without an upper tick boundary, are unsupported.
    function read() external view returns (uint256 priceWad, int24 referenceTick, uint64 updatedAt);
}

interface IVennorHook {
    error PoolNotOpen();

    function isSealed() external view returns (bool);
    function registeredVault(address vault) external view returns (bool);
    function postOrder(bool sellToken0, uint256 limitPriceWad, uint64 deadline) external;
    function clearOrder() external;
    function openedAt() external view returns (uint48);
}

interface IStrategyVault {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function curator() external view returns (address);
    function clearinghouse() external view returns (address);
    function poolManager() external view returns (address);
    function oracle() external view returns (address);
    function poolKey() external view returns (PoolKey memory);
    function poolId() external view returns (bytes32);
    function policyHash() external view returns (bytes32);
    function mandate() external view returns (VennorTypes.Mandate memory);
    function phase() external view returns (VennorTypes.Phase);
    function position() external view returns (VennorTypes.Position memory);
    function positionEpoch() external view returns (uint256);
    function remainingBudgetQuote() external view returns (uint256);
    function managementPaused() external view returns (bool);
    function openConsentUntil() external view returns (uint48);
    function openable() external view returns (bool);
    function hookContext() external view returns (VennorTypes.HookContext memory);
    function sessionReference() external view returns (uint256 priceWad, int24 referenceTick, uint64 updatedAt);
    function totalAssets() external view returns (uint256 amount0, uint256 amount1);

    function beginSession(bytes32 batchId, uint256 expectedEpoch) external;
    function prepareRebalance() external returns (uint256 before0, uint256 before1);
    function paySettlement(address to, uint256 amount0, uint256 amount1) external;
    function addPosition(int24 lower, int24 upper, uint128 minLiquidity) external returns (uint128 liquidity);
    /// @return chargedCost The larger of reported execution costs and actual
    /// marked portfolio loss, charged to the fixed nonrefilling session budget.
    function finishSession(
        uint256 costQuoteAtoms,
        uint256 priceWad,
        uint256 beforeValueQuoteAtoms,
        uint256 maxActionCostQuoteAtoms
    ) external returns (uint256 chargedCost);

    function deposit(uint256 max0, uint256 max1, uint256 minShares, address receiver)
        external
        returns (uint256 shares, uint256 used0, uint256 used1);
    function approveOpen(uint48 validUntil) external;
    function activate(uint128 minLiquidity) external returns (uint128 liquidity);
    function exit(uint256 shares, address receiver, uint256 min0, uint256 min1)
        external
        returns (uint256 amount0, uint256 amount1);
    function setManagementPaused(bool paused) external;

    function flow()
        external
        view
        returns (bool open, bool sellToken0, uint64 deadline, uint256 sellStart, uint256 priceWad, bytes32 id);
    function sessionFlow() external view returns (bytes32 flowId, uint256 sold, uint256 bought);
    function openFlow(
        bytes32 flowId,
        uint256 expectedEpoch,
        bool sellToken0,
        uint256 amount,
        uint256 signedLimitWad,
        uint64 deadline
    ) external returns (uint256 priceWad);
    function closeFlow() external;
}
