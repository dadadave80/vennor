// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

abstract contract FactoryBound {
    address public immutable factory;

    error InvalidFactory();
    error OnlyFactory();

    constructor(address factory_) {
        if (factory_ == address(0)) revert InvalidFactory();
        factory = factory_;
    }

    modifier onlyFactory() {
        if (msg.sender != factory) revert OnlyFactory();
        _;
    }
}
