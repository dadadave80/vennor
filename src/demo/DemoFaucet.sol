// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/// @title DemoFaucet
/// @notice Pays a fixed amount of both demo tokens to any externally owned account once per 24 hours
/// from its own balance. Contract callers are refused, so one transaction cannot spawn fresh addresses
/// to drain the float. When configured with an ETH amount, it also forwards that ETH to a caller holding less
/// than `ETH_THRESHOLD`, while its ETH float lasts. The tokens have no market value.
contract DemoFaucet is Ownable {
    using SafeERC20 for IERC20;

    uint64 public constant COOLDOWN = 24 hours;
    uint256 public constant ETH_THRESHOLD = 0.0005 ether;

    IERC20 public immutable token0;
    IERC20 public immutable token1;
    uint256 private immutable dripAmount0;
    uint256 private immutable dripAmount1;
    uint256 private immutable dripEth;

    mapping(address account => uint64 nextAt) public nextDripAt;

    event Dripped(address indexed to, uint256 a0, uint256 a1, uint256 eth);

    error DripCooldown(uint64 nextAt);
    error FaucetEmpty();
    error EoaOnly();

    /// @param _token0 The pair's currency0.
    /// @param _token1 The pair's currency1.
    /// @param _amount0 token0 atoms per drip.
    /// @param _amount1 token1 atoms per drip.
    /// @param _ethAmount Wei forwarded per drip to a low-balance caller; zero disables the forward.
    /// @param _owner Account that may withdraw the faucet's balances.
    constructor(IERC20 _token0, IERC20 _token1, uint256 _amount0, uint256 _amount1, uint256 _ethAmount, address _owner)
        Ownable(_owner)
    {
        token0 = _token0;
        token1 = _token1;
        dripAmount0 = _amount0;
        dripAmount1 = _amount1;
        dripEth = _ethAmount;
    }

    /// @notice Accepts the ETH float. Anyone may top it up.
    receive() external payable {}

    /// @notice Sends the caller one drip of both tokens and, when eligible, the ETH forward.
    function drip() external {
        if (msg.sender != tx.origin) revert EoaOnly();
        uint64 nextAt = nextDripAt[msg.sender];
        if (block.timestamp < nextAt) revert DripCooldown(nextAt);
        if (token0.balanceOf(address(this)) < dripAmount0 || token1.balanceOf(address(this)) < dripAmount1) {
            revert FaucetEmpty();
        }
        nextDripAt[msg.sender] = uint64(block.timestamp) + COOLDOWN;
        uint256 eth =
            dripEth != 0 && msg.sender.balance < ETH_THRESHOLD && address(this).balance >= dripEth ? dripEth : 0;
        token0.safeTransfer(msg.sender, dripAmount0);
        token1.safeTransfer(msg.sender, dripAmount1);
        if (eth != 0) Address.sendValue(payable(msg.sender), eth);
        emit Dripped(msg.sender, dripAmount0, dripAmount1, eth);
    }

    /// @notice The amounts one drip pays.
    function amounts() external view returns (uint256 token0Amount, uint256 token1Amount, uint256 ethAmount) {
        return (dripAmount0, dripAmount1, dripEth);
    }

    /// @notice Returns tokens to the owner's chosen recipient.
    function withdraw(IERC20 _token, address _to, uint256 _amount) external onlyOwner {
        _token.safeTransfer(_to, _amount);
    }

    /// @notice Returns ETH from the float.
    function withdrawEth(address payable _to, uint256 _amount) external onlyOwner {
        Address.sendValue(_to, _amount);
    }
}
