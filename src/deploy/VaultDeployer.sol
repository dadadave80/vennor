// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// External: OpenZeppelin
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";

// External: Uniswap
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

// Internal
import {StrategyVault} from "src/StrategyVault.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {IReferenceOracle} from "src/interfaces/IReferenceOracle.sol";
import {VennorTypes} from "src/VennorTypes.sol";

/// @title VaultDeployer
/// @notice Deploys the strategy vault at its predicted CREATE2 address.
contract VaultDeployer is FactoryBound {
    /// @param _factory Address permitted to deploy through this contract.
    constructor(address _factory) FactoryBound(_factory) {}

    /// @notice Deploys the vault on behalf of the bound factory.
    /// @param _salt CREATE2 salt derived by the factory.
    /// @param _manager Pool manager used by the vault.
    /// @param _key Pool key for the new vault.
    /// @param _curator Address authorized to sign rebalance instructions.
    /// @param _clearinghouse Contract authorized to settle vault rebalances.
    /// @param _oracle Reference price source used for mandate checks.
    /// @param _policy Permanent limits for this vault.
    /// @return vault_ Deployed vault.
    function deploy(
        bytes32 _salt,
        IPoolManager _manager,
        PoolKey calldata _key,
        address _curator,
        address _clearinghouse,
        IReferenceOracle _oracle,
        VennorTypes.Mandate calldata _policy
    ) external onlyFactory returns (StrategyVault vault_) {
        return StrategyVault(Create2.deploy(0, _salt, _initCode(_manager, _key, _curator, _clearinghouse, _oracle, _policy)));
    }

    /// @notice Computes the CREATE2 address for the supplied salt and constructor arguments.
    /// @param _salt CREATE2 salt derived by the factory.
    /// @param _manager Pool manager used by the vault.
    /// @param _key Pool key for the new vault.
    /// @param _curator Address authorized to sign rebalance instructions.
    /// @param _clearinghouse Contract authorized to settle vault rebalances.
    /// @param _oracle Reference price source used for mandate checks.
    /// @param _policy Permanent limits for this vault.
    /// @return predictedAddress_ Address the deployment will occupy.
    function predict(
        bytes32 _salt,
        IPoolManager _manager,
        PoolKey calldata _key,
        address _curator,
        address _clearinghouse,
        IReferenceOracle _oracle,
        VennorTypes.Mandate calldata _policy
    ) external view returns (address predictedAddress_) {
        return Create2.computeAddress(_salt, keccak256(_initCode(_manager, _key, _curator, _clearinghouse, _oracle, _policy)));
    }

    function _initCode(
        IPoolManager _manager,
        PoolKey calldata _key,
        address _curator,
        address _clearinghouse,
        IReferenceOracle _oracle,
        VennorTypes.Mandate calldata _policy
    ) private view returns (bytes memory initCode_) {
        return bytes.concat(
            type(StrategyVault).creationCode, abi.encode(_manager, _key, _curator, _clearinghouse, _oracle, _policy, factory)
        );
    }
}
