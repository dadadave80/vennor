// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IStrategyVault, IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {CrossingMath} from "src/CrossingMath.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";

/// @notice Read-only model called via deployless eth_call. No signature or solver funding is assumed.
contract AgentPreflight {
    error UnusableReference();
    error UnusableLiquidity();

    struct Result {
        uint256 assets0;
        uint256 assets1;
        uint256 idle0;
        uint256 idle1;
        uint128 liquidity;
        uint256 charged;
    }

    function observe(IStrategyVault vault)
        public
        view
        returns (uint160 spot, int24 spotTick, uint256 price, int24 tick, uint64 updated)
    {
        (spot, spotTick,,) = StateLibrary.getSlot0(IPoolManager(vault.poolManager()), PoolId.wrap(vault.poolId()));
        (price, tick, updated) = IReferenceOracle(vault.oracle()).read();
        if (spot == 0 || tick < TickMath.MIN_TICK || tick >= TickMath.MAX_TICK) revert UnusableReference();
        uint256 lo = TickMath.getSqrtPriceAtTick(tick);
        uint256 hi = TickMath.getSqrtPriceAtTick(tick + 1);
        uint256 lower = FullMath.mulDiv(lo, lo * 1e18, 1 << 192);
        if (lower == 0 || price < lower || price > FullMath.mulDivRoundingUp(hi, hi * 1e18, 1 << 192)) {
            revert UnusableReference();
        }
    }

    function preview(
        IStrategyVault vault,
        int24 lower,
        int24 upper,
        bool sell0,
        uint256 sold,
        uint256 gross,
        uint256 fee
    ) external view returns (Result memory r) {
        (uint160 spot,, uint256 price,,) = observe(vault);
        (uint256 a0, uint256 a1) = vault.totalAssets();
        uint256 beforeValue = CrossingMath.valueFloor(a0, price) + a1;
        uint256 soldValue = sell0 ? CrossingMath.valueCeil(sold, price) : sold;
        uint256 boughtValue = sell0 ? gross : CrossingMath.valueFloor(gross, price);
        uint256 tradeCost = (soldValue > boughtValue ? soldValue - boughtValue : 0) + fee;
        a0 = sell0 ? a0 - sold : a0 + gross;
        a1 = (sell0 ? a1 + gross : a1 - sold) - fee;
        uint160 lo = TickMath.getSqrtPriceAtTick(lower);
        uint160 hi = TickMath.getSqrtPriceAtTick(upper);
        uint160 start0 = spot < lo ? lo : spot;
        uint160 end1 = spot > hi ? hi : spot;
        uint256 liq = type(uint256).max;
        if (spot < hi) liq = FullMath.mulDiv(a0, FullMath.mulDiv(start0, hi, 1 << 96), hi - start0);
        if (spot > lo) {
            uint256 liq1 = FullMath.mulDiv(a1, 1 << 96, end1 - lo);
            if (liq1 < liq) liq = liq1;
        }
        if (liq == 0 || liq > uint128(type(int128).max)) revert UnusableLiquidity();
        r.liquidity = uint128(liq);
        r.idle0 = a0;
        r.idle1 = a1;
        r.assets0 = a0;
        r.assets1 = a1;
        if (spot < hi) {
            r.idle0 -= SqrtPriceMath.getAmount0Delta(start0, hi, r.liquidity, true);
            r.assets0 = r.idle0 + SqrtPriceMath.getAmount0Delta(start0, hi, r.liquidity, false);
        }
        if (spot > lo) {
            r.idle1 -= SqrtPriceMath.getAmount1Delta(lo, end1, r.liquidity, true);
            r.assets1 = r.idle1 + SqrtPriceMath.getAmount1Delta(lo, end1, r.liquidity, false);
        }
        uint256 afterValue = CrossingMath.valueFloor(r.assets0, price) + r.assets1;
        uint256 loss = beforeValue > afterValue ? beforeValue - afterValue : 0;
        if (loss > tradeCost && loss - tradeCost > vault.mandate().roundingToleranceQuote) revert UnusableLiquidity();
        r.charged = loss > tradeCost ? loss : tradeCost;
    }
}
