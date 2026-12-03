// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PairClearinghouse} from "../../src/PairClearinghouse.sol";
import {VennorTypes} from "../../src/VennorTypes.sol";
import {IStrategyVault} from "../../src/interfaces/IStrategyVault.sol";

/// @notice Gas-only visitor entry point for two dedicated Unichain Sepolia demo vaults at a fixed 1:1 reference.
contract WorkspaceRebalancer {
    uint256 public constant LOT = 0.1 ether;
    address private immutable installer = msg.sender;
    PairClearinghouse public clearinghouse;
    bytes32 private approvedA;
    bytes32 private approvedB;

    event Rebalanced(address indexed caller, bytes32 indexed batchId, bool vaultASoldToken0);

    constructor() {
        require(block.chainid == 1301, "Unichain Sepolia only");
    }

    /// @dev One-time setup after the factory deposit window. Public swaps stay closed on this demonstration pool.
    function activate(PairClearinghouse _clearinghouse) external {
        require(msg.sender == installer && address(clearinghouse) == address(0), "Already configured or unauthorized");
        clearinghouse = _clearinghouse;
        _activate(IStrategyVault(_clearinghouse.vaultA()));
        _activate(IStrategyVault(_clearinghouse.vaultB()));
    }

    function _activate(IStrategyVault _vault) private {
        require(_vault.curator() == address(this), "Unexpected curator");
        _vault.approveOpen(uint48(block.timestamp));
        _vault.activate(1);
        _vault.approveOpen(0);
    }

    /// @notice Authorizes only the two intents constructed during this exact clearinghouse call.
    function isValidSignature(bytes32 _digest, bytes calldata _signature) external view returns (bytes4 magic_) {
        return msg.sender == address(clearinghouse) && _signature.length == 0 && _digest != bytes32(0)
            && (_digest == approvedA || _digest == approvedB) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function rebalance() external returns (bytes32 batchId_) {
        require(address(clearinghouse) != address(0) && approvedA == bytes32(0), "Workspace unavailable");
        IStrategyVault a = IStrategyVault(clearinghouse.vaultA());
        IStrategyVault b = IStrategyVault(clearinghouse.vaultB());
        bool sell0 = a.positionEpoch() % 2 == 1;
        VennorTypes.Intent memory first = _intent(a, sell0);
        VennorTypes.Intent memory second = _intent(b, !sell0);
        approvedA = clearinghouse.hashIntent(first);
        approvedB = clearinghouse.hashIntent(second);
        batchId_ = clearinghouse.execute(first, second, "", "", VennorTypes.FillPlan(true, 0, 0, 0, 0));
        delete approvedA;
        delete approvedB;
        emit Rebalanced(msg.sender, batchId_, sell0);
    }

    function _intent(IStrategyVault _vault, bool _sell0) private view returns (VennorTypes.Intent memory intent_) {
        VennorTypes.Position memory position = _vault.position();
        intent_.vault = address(_vault);
        intent_.poolId = _vault.poolId();
        intent_.policyHash = _vault.policyHash();
        intent_.positionEpoch = _vault.positionEpoch();
        intent_.nonce = intent_.positionEpoch;
        intent_.validAfter = uint64(block.timestamp);
        intent_.deadline = uint64(block.timestamp);
        intent_.lower = position.lower;
        intent_.upper = position.upper;
        intent_.sellToken0 = _sell0;
        intent_.sellAmount = LOT;
        intent_.minBuyAmount = LOT;
        intent_.minLiquidity = 1;
        intent_.maxActionCostQuote = 10; // Allow only vault rounding dust, in token atoms.
        intent_.minPriceWad = 1 ether;
        intent_.maxPriceWad = 1 ether;
    }
}
