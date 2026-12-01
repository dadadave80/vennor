// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title FactoryBound
/// @notice Restricts deployment to the designated factory.
abstract contract FactoryBound {
    address public immutable factory;

    error InvalidFactory();
    error OnlyFactory();

    /// @param _factory Nonzero address authorized to use the deployer.
    constructor(address _factory) {
        if (_factory == address(0)) revert InvalidFactory();
        factory = _factory;
    }

    modifier onlyFactory() {
        if (msg.sender != factory) revert OnlyFactory();
        _;
    }
}
