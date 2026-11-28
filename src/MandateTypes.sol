// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

library MandateTypes {
    /// @dev All value amounts are token1 atomic units. priceWad is token1 atomic
    /// units per token0 atomic unit multiplied by 1e18.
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

    enum Phase {
        Setup,
        Active,
        Closed
    }
    enum Mode {
        None,
        Activate,
        Rebalance,
        Exit
    }

    struct Position {
        int24 lower;
        int24 upper;
        uint128 liquidity;
    }

    /// @dev An operation is armed only around the vault's direct call to
    /// PoolManager.modifyLiquidity. Zero delta is a valid fee-collection poke.
    struct HookContext {
        bool armed;
        Mode mode;
        bytes32 sessionId;
        int24 lower;
        int24 upper;
        int256 liquidityDelta;
        bytes32 salt;
    }
}
