// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: Uniswap
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @title CrossingMath
/// @notice Exact crossing in atomic token units. Price is quote atoms per base
/// atom scaled by 1e18; it is not a human-readable token price.
library CrossingMath {
    uint256 internal constant WAD = 1e18;
    error InvalidPrice();

    /// @notice Computes the amounts exchanged between two opposing sell legs.
    /// @dev The base seller receives the rounded-up quote amount. The quote
    /// seller bears at most one quote atom of adverse rounding, charged by the
    /// clearinghouse. Comparing 512-bit products avoids an overflowing quotient
    /// in min(amount0, amount1 * WAD / priceWad).
    /// @param _amount0 Available token0 atoms.
    /// @param _amount1 Available token1 atoms.
    /// @param _priceWad Token1 atoms per token0 atom scaled by 1e18.
    /// @return matched0_ Token0 atoms exchanged.
    /// @return matched1_ Token1 atoms exchanged.
    function cross(uint256 _amount0, uint256 _amount1, uint256 _priceWad)
        internal pure returns (uint256 matched0_, uint256 matched1_)
    {
        if (_priceWad == 0) revert InvalidPrice();
        if (productLe(_amount0, _priceWad, _amount1, WAD)) matched0_ = _amount0;
        else matched0_ = FullMath.mulDiv(_amount1, WAD, _priceWad);
        matched1_ = FullMath.mulDivRoundingUp(matched0_, _priceWad, WAD);
    }

    /// @dev Values token0 in token1 atoms, rounding down.
    function valueFloor(uint256 _amount0, uint256 _priceWad) internal pure returns (uint256 quoteValue_) {
        return FullMath.mulDiv(_amount0, _priceWad, WAD);
    }

    /// @dev Values token0 in token1 atoms, rounding up.
    function valueCeil(uint256 _amount0, uint256 _priceWad) internal pure returns (uint256 quoteValue_) {
        return FullMath.mulDivRoundingUp(_amount0, _priceWad, WAD);
    }

    /// @dev Compares a*b <= c*d at full 512-bit precision.
    function productLe(uint256 _a, uint256 _b, uint256 _c, uint256 _d) internal pure returns (bool lessThanOrEqual_) {
        (uint256 ahi, uint256 alo) = fullProduct(_a, _b);
        (uint256 bhi, uint256 blo) = fullProduct(_c, _d);
        return ahi < bhi || (ahi == bhi && alo <= blo);
    }

    function fullProduct(uint256 _a, uint256 _b) private pure returns (uint256 hi_, uint256 lo_) {
        assembly ("memory-safe") {
            let mm := mulmod(_a, _b, not(0))
            lo_ := mul(_a, _b)
            hi_ := sub(sub(mm, lo_), lt(mm, lo_))
        }
    }
}
