// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

// Internal
import {IReferenceOracle} from "../interfaces/IReferenceOracle.sol";

/// @title VennorDemoToken
/// @notice Demo currency. The receiver of the initial supply is its only minter, so it can
/// fund public swappers on the demo pair.
contract VennorDemoToken is ERC20 {
    address public immutable minter;

    error NotMinter();

    /// @notice Creates the Sepolia demo token and mints the initial supply to its minter.
    /// @param _symbol Display symbol for the demo currency.
    /// @param _receiver Recipient of the initial supply and sole minter.
    constructor(string memory _symbol, address _receiver) ERC20(string.concat("Vennor demo ", _symbol), _symbol) {
        require(block.chainid == 1301, "Unichain Sepolia only");
        minter = _receiver;
        _mint(_receiver, 200 ether);
    }

    /// @notice Issues demo tokens to a recipient. Only the original minter may call.
    /// @param _to Address receiving the tokens.
    /// @param _amount Amount in token atoms.
    function mint(address _to, uint256 _amount) external {
        if (msg.sender != minter) revert NotMinter();
        _mint(_to, _amount);
    }
}

/// @title VennorDemoOracle
/// @notice Synthetic 1:1 price for two equally denominated test tokens. No market data.
contract VennorDemoOracle is IReferenceOracle {
    /// @inheritdoc IReferenceOracle
    function read() external view returns (uint256 priceWad_, int24 referenceTick_, uint64 updatedAt_) {
        return (1 ether, 0, uint64(block.timestamp));
    }
}
