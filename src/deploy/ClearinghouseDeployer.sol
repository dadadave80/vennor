// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// External: OpenZeppelin
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";

// External: Uniswap
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";

// Internal
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";

/// @title ClearinghouseDeployer
/// @notice Deploys the pair clearinghouse at its predicted CREATE2 address.
contract ClearinghouseDeployer is FactoryBound {
    /// @param _factory Address permitted to deploy through this contract.
    constructor(address _factory) FactoryBound(_factory) {}

    /// @notice Deploys the clearinghouse on behalf of the bound factory.
    /// @param _salt CREATE2 salt derived by the factory.
    /// @param _manager Pool manager used by the clearinghouse.
    /// @return clearinghouse_ Deployed clearinghouse.
    function deploy(bytes32 _salt, IPoolManager _manager) external onlyFactory returns (PairClearinghouse clearinghouse_) {
        return PairClearinghouse(Create2.deploy(0, _salt, _initCode(_manager)));
    }

    /// @notice Computes the CREATE2 address for the supplied salt and constructor arguments.
    /// @param _salt CREATE2 salt derived by the factory.
    /// @param _manager Pool manager used by the clearinghouse.
    /// @return predictedAddress_ Address the deployment will occupy.
    function predict(bytes32 _salt, IPoolManager _manager) external view returns (address predictedAddress_) {
        return Create2.computeAddress(_salt, keccak256(_initCode(_manager)));
    }

    function _initCode(IPoolManager _manager) private view returns (bytes memory initCode_) {
        return bytes.concat(type(PairClearinghouse).creationCode, abi.encode(_manager, factory));
    }
}
