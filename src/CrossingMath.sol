// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @notice Exact crossing in atomic token units. Price is quote atoms per base
/// atom scaled by 1e18; it is not a human-readable token price.
library CrossingMath {
    uint256 internal constant WAD = 1e18;
    error InvalidPrice();

    /// @dev The base seller receives the rounded-up quote amount. The quote
    /// seller bears at most one quote atom of adverse rounding, charged by the
    /// clearinghouse. Comparing 512-bit products avoids an overflowing quotient
    /// in min(amount0, amount1 * WAD / priceWad).
    function cross(uint256 amount0, uint256 amount1, uint256 priceWad)
        internal pure returns (uint256 matched0, uint256 matched1)
    {
        if (priceWad == 0) revert InvalidPrice();
        if (productLe(amount0, priceWad, amount1, WAD)) matched0 = amount0;
        else matched0 = FullMath.mulDiv(amount1, WAD, priceWad);
        matched1 = FullMath.mulDivRoundingUp(matched0, priceWad, WAD);
    }

    function valueFloor(uint256 amount0, uint256 priceWad) internal pure returns (uint256) {
        return FullMath.mulDiv(amount0, priceWad, WAD);
    }

    function valueCeil(uint256 amount0, uint256 priceWad) internal pure returns (uint256) {
        return FullMath.mulDivRoundingUp(amount0, priceWad, WAD);
    }

    function productLe(uint256 a, uint256 b, uint256 c, uint256 d) internal pure returns (bool) {
        (uint256 ahi, uint256 alo) = fullProduct(a, b);
        (uint256 bhi, uint256 blo) = fullProduct(c, d);
        return ahi < bhi || (ahi == bhi && alo <= blo);
    }

    function fullProduct(uint256 a, uint256 b) private pure returns (uint256 hi, uint256 lo) {
        assembly ("memory-safe") {
            let mm := mulmod(a, b, not(0))
            lo := mul(a, b)
            hi := sub(sub(mm, lo), lt(mm, lo))
        }
    }
}
