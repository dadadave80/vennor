// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title IReferenceOracle
/// @notice Price and tick observations used to value vault inventory.
interface IReferenceOracle {
    /// @notice Reads the reference price, tick and observation time used to check a vault's mandate.
    /// @dev The vault checks tick/price coherence with outward integer rounding. The terminal MAX_TICK
    /// and ticks whose lower price rounds to zero at this precision are unsupported.
    /// @return priceWad_ Token1 atoms per token0 atom, scaled by 1e18.
    /// @return referenceTick_ Uniswap v4 tick corresponding to the price observation.
    /// @return updatedAt_ Unix timestamp of the observation, in seconds.
    function read() external view returns (uint256 priceWad_, int24 referenceTick_, uint64 updatedAt_);
}
