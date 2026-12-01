// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: Uniswap
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

// Internal
import {IReferenceOracle} from "./IReferenceOracle.sol";
import {VennorTypes} from "../VennorTypes.sol";

/// @title IVennorHook
/// @notice Vault registration, trading status and order management.
interface IVennorHook {
    error PoolNotOpen();

    /// @notice Whether registration of the two vaults is final.
    function isSealed() external view returns (bool isSealed_);

    /// @notice Whether the hook has registered the given vault.
    /// @param _vault Address to look up in the registry.
    function registeredVault(address _vault) external view returns (bool registered_);

    /// @notice Posts the calling vault's order against swap flow after trading has opened.
    /// @param _sellToken0 True if the vault sells token0 and receives token1.
    /// @param _limitPriceWad Token1 atoms per token0 atom, scaled by 1e18. A floor for token0 sales and a cap for token1 sales.
    /// @param _deadline Last Unix second in which the hook may fill the order.
    function postOrder(bool _sellToken0, uint256 _limitPriceWad, uint64 _deadline) external;

    /// @notice Removes the calling vault's outstanding order from the hook.
    function clearOrder() external;

    /// @notice Unix timestamp of the first swap that opened trading, or zero before opening.
    function openedAt() external view returns (uint48 openedAt_);
}

/// @title IStrategyVault
/// @notice Vault lifecycle, accounting and settlement interface.
interface IStrategyVault {
    //*//////////////////////////////////////////////////////////////////////////
    //                                VAULT VIEWS
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Address of the pool's base asset.
    function token0() external view returns (address token0_);

    /// @notice Address of the pool's quote asset, whose atomic units denominate the cost budget.
    function token1() external view returns (address token1_);

    /// @notice Address authorized to sign rebalance intents, consent to opening and pause management.
    function curator() external view returns (address curator_);

    /// @notice Contract authorized to open flows and coordinate rebalance sessions for this vault.
    function clearinghouse() external view returns (address clearinghouse_);

    /// @notice Uniswap v4 PoolManager that holds the vault's liquidity position and claim balances.
    function poolManager() external view returns (address poolManager_);

    /// @notice Reference price source used for mandate checks and session accounting.
    function oracle() external view returns (address oracle_);

    /// @notice Currency pair, fee, tick spacing and hook identifying this vault's v4 pool.
    function poolKey() external view returns (PoolKey memory poolKey_);

    /// @notice Pool ID derived from the vault's fixed pool key.
    function poolId() external view returns (bytes32 poolId_);

    /// @notice Keccak-256 hash of the ABI-encoded mandate bound into signed intents.
    function policyHash() external view returns (bytes32 policyHash_);

    /// @notice Fixed strategy limits, subscription window and cost policy for this vault.
    function mandate() external view returns (VennorTypes.Mandate memory mandate_);

    /// @notice Current lifecycle phase of the vault: Setup, Active or Closed.
    function phase() external view returns (VennorTypes.Phase phase_);

    /// @notice Tick bounds and liquidity of the position managed by this vault.
    function position() external view returns (VennorTypes.Position memory position_);

    /// @notice Position version that a new intent must match when it starts a session or flow.
    function positionEpoch() external view returns (uint256 positionEpoch_);

    /// @notice Remaining lifetime cost budget in token1 atoms. Redemptions scale it to the remaining supply.
    function remainingBudgetQuote() external view returns (uint256 remainingBudgetQuote_);

    /// @notice Whether the curator has paused management. Shareholders retain their in-kind exit.
    function managementPaused() external view returns (bool managementPaused_);

    /// @notice Last Unix second covered by the curator's consent to opening, or zero if revoked.
    function openConsentUntil() external view returns (uint48 openConsentUntil_);

    /// @notice Whether this active vault currently consents to opening trading at the pool price.
    /// @dev Requires live consent, an unexpired mandate, unpaused management and a valid reference. Oracle read failures return false.
    function openable() external view returns (bool openable_);

    /// @notice Liquidity operation the vault has armed for its hook to authenticate during a PoolManager call.
    function hookContext() external view returns (VennorTypes.HookContext memory hookContext_);

    /// @notice Reads the reference cached for the current operation. The cache is cleared when the operation ends.
    /// @return priceWad_ Token1 atoms per token0 atom, scaled by 1e18.
    /// @return referenceTick_ Tick associated with the cached price.
    /// @return updatedAt_ Unix timestamp of that price observation.
    function sessionReference() external view returns (uint256 priceWad_, int24 referenceTick_, uint64 updatedAt_);

    /// @notice Returns the vault's wallet inventory, accounted flow claims, position principal and accrued fees.
    /// @dev Both totals are in native token units and require no oracle read.
    /// @return amount0_ Total entitlement in token0 atoms.
    /// @return amount1_ Total entitlement in token1 atoms.
    function totalAssets() external view returns (uint256 amount0_, uint256 amount1_);

    //*//////////////////////////////////////////////////////////////////////////
    //                             REBALANCE SESSIONS
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Opens a clearinghouse rebalance session and snapshots its reference price.
    /// @param _batchId Nonzero identifier for this settlement.
    /// @param _expectedEpoch Position version authorized by the curator's intent.
    function beginSession(bytes32 _batchId, uint256 _expectedEpoch) external;

    /// @notice Collects fees, withdraws the old position and sweeps any open flow for the clearinghouse.
    /// @return before0_ Exact wallet balance of token0 atoms after preparation.
    /// @return before1_ Exact wallet balance of token1 atoms after preparation.
    function prepareRebalance() external returns (uint256 before0_, uint256 before1_);

    /// @notice Transfers settlement inventory at the clearinghouse's request before the new position is installed.
    /// @param _to Recipient of the settlement tokens.
    /// @param _amount0 Token0 atoms to transfer.
    /// @param _amount1 Token1 atoms to transfer.
    function paySettlement(address _to, uint256 _amount0, uint256 _amount1) external;

    /// @notice Installs the replacement position for a prepared clearinghouse session.
    /// @param _lower Lower tick of the new range.
    /// @param _upper Upper tick of the new range.
    /// @param _minLiquidity Smallest acceptable liquidity for the new position.
    /// @return liquidity_ Liquidity installed in the new range.
    function addPosition(int24 _lower, int24 _upper, uint128 _minLiquidity) external returns (uint128 liquidity_);

    /// @notice Checks the installed position and charges the session cost to the remaining budget.
    /// @param _costQuoteAtoms Execution costs reported by the clearinghouse, before any swept flow loss.
    /// @param _priceWad Cached reference price in token1 atoms per token0 atom, scaled by 1e18.
    /// @param _beforeValueQuoteAtoms Pre-settlement wallet inventory valued at the cached reference, in token1 atoms.
    /// @param _maxActionCostQuoteAtoms Maximum charge authorized for this action, in token1 atoms.
    /// @return chargedCost_ Larger of reported cost and marked portfolio loss, plus any swept flow loss, in token1 atoms.
    function finishSession(
        uint256 _costQuoteAtoms,
        uint256 _priceWad,
        uint256 _beforeValueQuoteAtoms,
        uint256 _maxActionCostQuoteAtoms
    ) external returns (uint256 chargedCost_);

    //*//////////////////////////////////////////////////////////////////////////
    //                              VAULT LIFECYCLE
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Subscribes both assets before the deposit cutoff in exchange for vault shares.
    /// @dev The bootstrapper seeds exactly 1e18 share units. Subsequent deposits buy the existing ratio with token payments rounded up.
    /// @param _max0 Maximum token0 atoms the caller will contribute.
    /// @param _max1 Maximum token1 atoms the caller will contribute.
    /// @param _minShares Minimum share units the receiver must receive.
    /// @param _receiver Address to receive the shares.
    /// @return shares_ Share units minted.
    /// @return used0_ Token0 atoms collected.
    /// @return used1_ Token1 atoms collected.
    function deposit(uint256 _max0, uint256 _max1, uint256 _minShares, address _receiver)
        external
        returns (uint256 shares_, uint256 used0_, uint256 used1_);

    /// @notice Grants or revokes the curator's consent to open trading at the pool price. Calls after mandate expiry revert.
    /// @param _validUntil Inclusive Unix timestamp, at most MAX_OPEN_CONSENT seconds from now. Use zero to revoke.
    function approveOpen(uint48 _validUntil) external;

    /// @notice Installs the initial range after subscriptions close while the curator's consent is live. Anyone may activate.
    /// @param _minLiquidity Minimum acceptable initial liquidity.
    /// @return liquidity_ Liquidity installed by activation.
    function activate(uint128 _minLiquidity) external returns (uint128 liquidity_);

    /// @notice Burns the caller's shares for both assets in kind, including while management is paused. Redemption requires no oracle read.
    /// @param _shares Share units to redeem.
    /// @param _receiver Address to receive the underlying assets.
    /// @param _min0 Minimum acceptable token0 atoms.
    /// @param _min1 Minimum acceptable token1 atoms.
    /// @return amount0_ Token0 atoms paid.
    /// @return amount1_ Token1 atoms paid.
    function exit(uint256 _shares, address _receiver, uint256 _min0, uint256 _min1)
        external
        returns (uint256 amount0_, uint256 amount1_);

    /// @notice Lets the curator pause or resume management. Pausing recalls the hook's outstanding sell allowance.
    /// @param _paused True to pause. Resuming management leaves the recalled allowance at zero.
    function setManagementPaused(bool _paused) external;

    //*//////////////////////////////////////////////////////////////////////////
    //                                 VAULT FLOW
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Reads the order currently resting against swaps in the pool.
    /// @return open_ Whether a flow is open.
    /// @return sellToken0_ True when token0 is the sell asset.
    /// @return deadline_ Last Unix second the order may fill.
    /// @return sellStart_ Original amount escrowed in sell-token atoms.
    /// @return priceWad_ Reference price at opening in token1 atoms per token0 atom, scaled by 1e18.
    /// @return id_ FlowIntent digest identifying the order.
    function flow()
        external
        view
        returns (bool open_, bool sellToken0_, uint64 deadline_, uint256 sellStart_, uint256 priceWad_, bytes32 id_);

    /// @notice Reads the open-flow fill amounts swept into the current settlement.
    /// @return flowId_ Identifier of the swept flow, or zero if none was swept.
    /// @return sold_ Sell-token atoms filled.
    /// @return bought_ Buy-token atoms credited.
    function sessionFlow() external view returns (bytes32 flowId_, uint256 sold_, uint256 bought_);

    /// @notice Escrows the signed sell leg as PoolManager claims for the hook to fill against swaps.
    /// @dev Retains the current range, position epoch, last rebalance time and cost budget.
    /// @param _flowId Nonzero FlowIntent digest authorized by the clearinghouse.
    /// @param _expectedEpoch Position version authorized by the intent.
    /// @param _sellToken0 True when token0 is the sell asset.
    /// @param _amount Sell-token atoms to escrow.
    /// @param _signedLimitWad Signed price floor for token0 sales or cap for token1 sales, in token1 atoms per token0 atom scaled by 1e18.
    /// @param _deadline Last permitted fill time, capped at mandate expiry.
    /// @return priceWad_ Reference price recorded at opening, in the same units as the signed limit.
    function openFlow(
        bytes32 _flowId,
        uint256 _expectedEpoch,
        bool _sellToken0,
        uint256 _amount,
        uint256 _signedLimitWad,
        uint64 _deadline
    ) external returns (uint256 priceWad_);

    /// @notice Recalls an open order and charges any flow loss. The curator can close it at any time;

    /// anyone may close it after its deadline. Closing reads no oracle and leaves the liquidity position in place.
    function closeFlow() external;
}
