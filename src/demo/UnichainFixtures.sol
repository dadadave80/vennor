// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IReferenceOracle} from "../interfaces/IStrategyVault.sol";

contract VennorDemoToken is ERC20 {
    constructor(string memory symbol_, address receiver) ERC20(string.concat("Vennor demo ", symbol_), symbol_) {
        require(block.chainid == 1301, "Unichain Sepolia only");
        _mint(receiver, 200 ether);
    }
}

/// @notice Synthetic 1:1 price for two equally denominated test tokens. No market data.
contract VennorDemoOracle is IReferenceOracle {
    function read() external view returns (uint256, int24, uint64) {
        return (1 ether, 0, uint64(block.timestamp));
    }
}
