// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: Uniswap
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";

// Internal
import {IReferenceOracle} from "./interfaces/IReferenceOracle.sol";

/// @title VennorTypes
/// @notice Data types for Vennor vaults, hook orders, signed settlements and pair deployments.
library VennorTypes {
    //*//////////////////////////////////////////////////////////////////////////
    //                                   VAULT
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Immutable limits on a vault’s range, inventory, timing and management costs.
    /// @dev All value amounts are token1 atomic units. priceWad is token1 atomic
    /// units per token0 atomic unit multiplied by 1e18.
    /// @param initialLower Lower tick of the initial position.
    /// @param initialUpper Upper tick of the initial position.
    /// @param minWidth Minimum position width in ticks.
    /// @param maxWidth Maximum position width in ticks.
    /// @param maxCenterDeviation Maximum distance in ticks between the position midpoint and reference tick.
    /// @param maxSpotDeviation Maximum distance in ticks between the pool spot and reference tick.
    /// @param minRebalanceInterval Minimum seconds between rebalances.
    /// @param oracleMaxAge Maximum age of an accepted reference observation in seconds.
    /// @param depositClose Unix timestamp at which deposits close and activation can begin.
    /// @param expiry Last Unix timestamp at which management is allowed.
    /// @param maxIdleBps Maximum idle value as basis points of total vault value.
    /// @param minBaseValueBps Minimum token0 value as basis points of total vault value.
    /// @param maxBaseValueBps Maximum token0 value as basis points of total vault value.
    /// @param maxActionCostBps Maximum action cost as basis points of the pre-action portfolio value.
    /// @param sessionBudgetQuote Lifetime management cost budget in token1 atoms.
    /// @param roundingToleranceQuote Allowance for rounding differences in token1 atoms.
    struct Mandate {
        int24 initialLower;
        int24 initialUpper;
        int24 minWidth;
        int24 maxWidth;
        int24 maxCenterDeviation;
        int24 maxSpotDeviation;
        uint32 minRebalanceInterval;
        uint32 oracleMaxAge;
        uint64 depositClose;
        uint64 expiry;
        uint16 maxIdleBps;
        uint16 minBaseValueBps;
        uint16 maxBaseValueBps;
        uint16 maxActionCostBps;
        uint256 sessionBudgetQuote;
        uint256 roundingToleranceQuote;
    }

    /// @notice Vault lifecycle, from subscriptions through active management to closure.
    enum Phase {
        Setup,
        Active,
        Closed
    }

    /// @notice Operation authorized during a pool-manager unlock. None denotes an idle vault.
    enum Mode {
        None,
        Activate,
        Rebalance,
        Exit
    }

    /// @notice The vault’s native v4 liquidity position.
    /// @param lower Lower tick of the range.
    /// @param upper Upper tick of the range.
    /// @param liquidity Liquidity units currently installed in the range.
    struct Position {
        int24 lower;
        int24 upper;
        uint128 liquidity;
    }

    /// @notice Expected liquidity change that the hook checks during the vault callback.
    /// @dev An operation is armed only around the vault's direct call to
    /// PoolManager.modifyLiquidity. Zero delta is a valid fee-collection poke.
    /// @param armed Whether the vault has authorized a liquidity modification.
    /// @param mode Vault operation making the request.
    /// @param sessionId Identifier of the active operation.
    /// @param lower Expected lower tick.
    /// @param upper Expected upper tick.
    /// @param liquidityDelta Signed liquidity change, or zero to collect fees.
    /// @param salt Position salt supplied to the pool manager.
    struct HookContext {
        bool armed;
        Mode mode;
        bytes32 sessionId;
        int24 lower;
        int24 upper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    /// @notice A vault’s outstanding sell leg and the reference used to account for its fills.
    /// @param open Whether the vault has an outstanding flow.
    /// @param sellToken0 True when the vault sells token0.
    /// @param deadline Last Unix timestamp when the order can fill.
    /// @param sellStart Sell-token atoms escrowed at opening.
    /// @param priceWad Opening reference price in token1 atoms per token0 atom, scaled by 1e18.
    /// @param id EIP-712 FlowIntent digest.
    struct Flow {
        bool open;
        bool sellToken0;
        uint64 deadline;
        uint256 sellStart;
        uint256 priceWad;
        bytes32 id;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                    HOOK
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Price and trading status recorded by the pool hook.
    /// @param tick Rate-limited reference tick.
    /// @param observedAt Unix timestamp of the last backed tick observation.
    /// @param blockNumber Block of the hook’s latest mark update.
    /// @param tradingOpen Whether public trading has opened.
    /// @param openedAt Unix timestamp of the first swap that opened trading.
    struct Mark {
        int24 tick;
        uint48 observedAt;
        uint48 blockNumber;
        bool tradingOpen;
        uint48 openedAt;
    }

    /// @notice A registered vault’s resting order for public swap flow.
    /// @param active Whether the order is posted.
    /// @param sellToken0 True when the vault offers token0.
    /// @param deadline Last Unix timestamp at which the hook may fill the order.
    /// @param limitPriceWad Minimum price for a token0 sale or maximum for a token1 sale, in token1 atoms per token0 atom scaled by 1e18.
    struct Order {
        bool active;
        bool sellToken0;
        uint64 deadline;
        uint256 limitPriceWad;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                 SETTLEMENT
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Curator-signed rebalance terms. The EIP-712 Intent and FlowIntent messages use these fields in this order.
    /// @param vault Vault whose inventory may be rebalanced.
    /// @param poolId Uniswap v4 pool identifier.
    /// @param policyHash Hash of the vault mandate.
    /// @param positionEpoch Vault position epoch covered by the signature.
    /// @param nonce Replay-protection nonce scoped to the vault.
    /// @param validAfter Earliest valid Unix timestamp, inclusive.
    /// @param deadline Last valid Unix timestamp, inclusive.
    /// @param lower Lower tick of the requested position.
    /// @param upper Upper tick of the requested position.
    /// @param sellToken0 True when selling token0 for token1.
    /// @param sellAmount Total authorized sale in sell-token atoms.
    /// @param minBuyAmount Minimum gross purchase in buy-token atoms.
    /// @param minLiquidity Minimum liquidity to install in the requested range.
    /// @param maxActionCostQuote Maximum total charge in token1 atoms.
    /// @param maxExplicitFeeQuote Maximum explicit solver fee in token1 atoms.
    /// @param minPriceWad Lowest acceptable reference price, scaled by 1e18.
    /// @param maxPriceWad Highest acceptable reference price, scaled by 1e18.
    struct Intent {
        address vault;
        bytes32 poolId;
        bytes32 policyHash;
        uint256 positionEpoch;
        uint256 nonce;
        uint64 validAfter;
        uint64 deadline;
        int24 lower;
        int24 upper;
        bool sellToken0;
        uint256 sellAmount;
        uint256 minBuyAmount;
        uint128 minLiquidity;
        uint256 maxActionCostQuote;
        uint256 maxExplicitFeeQuote;
        uint256 minPriceWad;
        uint256 maxPriceWad;
    }

    /// @notice Solver terms for a two-vault settlement. Buy quotes cover the unmatched portion before crediting prior flow fills.
    /// @param enableCross Whether opposing sell legs may cross between vaults.
    /// @param residualBuyA Buy-token atoms quoted for vault A’s unmatched leg.
    /// @param residualBuyB Buy-token atoms quoted for vault B’s unmatched leg.
    /// @param feeAQuote Explicit fee charged to vault A in token1 atoms.
    /// @param feeBQuote Explicit fee charged to vault B in token1 atoms.
    struct FillPlan {
        bool enableCross;
        uint256 residualBuyA;
        uint256 residualBuyB;
        uint256 feeAQuote;
        uint256 feeBQuote;
    }

    /// @notice Solver terms for settling one vault independently.
    /// @param residualBuy Buy-token atoms quoted for the leg before crediting prior flow fills.
    /// @param feeQuote Explicit fee in token1 atoms.
    struct SingleFillPlan {
        uint256 residualBuy;
        uint256 feeQuote;
    }

    /// @notice Discriminator for the payload passed through the pool-manager unlock.
    enum ExecutionKind {
        Pair,
        Single
    }

    /// @notice Per-vault working amounts used to reconcile a settlement.
    /// @param before0 Token0 assets before settlement.
    /// @param before1 Token1 assets before settlement.
    /// @param matchedSell Sell-token atoms crossed with the other vault.
    /// @param matchedBuy Buy-token atoms received from the other vault.
    /// @param residualSell Sell-token atoms routed to the solver.
    /// @param residualBuy Buy-token atoms supplied by the solver for that residual.
    /// @param costQuote Reported execution cost in token1 atoms.
    /// @param liquidity Newly installed liquidity units.
    /// @param flowSell Sell-token atoms previously filled against swap flow.
    /// @param flowBuy Buy-token atoms previously received from swap flow.
    struct Outcome {
        uint256 before0;
        uint256 before1;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
        uint256 costQuote;
        uint128 liquidity;
        uint256 flowSell;
        uint256 flowBuy;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                 DEPLOYMENT
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Inputs for predicting and deploying two vaults in one pool.
    /// @param manager Pool manager fixed by the factory.
    /// @param currency0 Address of the lower-sorted pool token.
    /// @param currency1 Address of the higher-sorted pool token.
    /// @param oracle Factory-approved oracle, or the zero address to use the pair’s hook.
    /// @param fee Pool fee in millionths.
    /// @param tickSpacing Spacing between usable ticks.
    /// @param initialSqrtPriceX96 Initial square-root pool price in Q64.96.
    /// @param curators Curator for each vault in deployment order.
    /// @param mandates Mandate for each vault in deployment order.
    /// @param salt Caller-selected salt included in the deployment identifier.
    struct PairConfig {
        IPoolManager manager;
        address currency0;
        address currency1;
        IReferenceOracle oracle;
        uint24 fee;
        int24 tickSpacing;
        uint160 initialSqrtPriceX96;
        address[2] curators;
        Mandate[2] mandates;
        bytes32 salt;
    }

    /// @notice Initial subscription for one vault.
    /// @param receiver Account receiving the initial vault shares.
    /// @param amount0 Token0 atoms supplied by the payer.
    /// @param amount1 Token1 atoms supplied by the payer.
    struct Seed {
        address receiver;
        uint256 amount0;
        uint256 amount1;
    }

    /// @notice Contract addresses and identifiers predicted or created by the factory.
    /// @param deploymentId Identifier derived from the chain, factory, payer, configuration, seeds and build.
    /// @param clearinghouse Settlement contract shared by the two vaults.
    /// @param hook Hook installed on the pool.
    /// @param vaults Vault addresses in the same order as the configuration.
    /// @param poolId Identifier of the initialized pool key.
    /// @param policyHashes Hash of each vault’s mandate in deployment order.
    struct Deployment {
        bytes32 deploymentId;
        address clearinghouse;
        address hook;
        address[2] vaults;
        bytes32 poolId;
        bytes32[2] policyHashes;
    }
}
