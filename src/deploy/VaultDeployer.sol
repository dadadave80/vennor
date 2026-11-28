// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";

contract VaultDeployer is FactoryBound {
    constructor(address factory_) FactoryBound(factory_) {}

    function deploy(
        bytes32 salt,
        IPoolManager manager,
        PoolKey calldata key,
        address curator,
        address clearinghouse,
        IReferenceOracle oracle,
        VennorTypes.Mandate calldata policy
    ) external onlyFactory returns (StrategyVault) {
        return StrategyVault(Create2.deploy(0, salt, _initCode(manager, key, curator, clearinghouse, oracle, policy)));
    }

    function predict(
        bytes32 salt,
        IPoolManager manager,
        PoolKey calldata key,
        address curator,
        address clearinghouse,
        IReferenceOracle oracle,
        VennorTypes.Mandate calldata policy
    ) external view returns (address) {
        return Create2.computeAddress(salt, keccak256(_initCode(manager, key, curator, clearinghouse, oracle, policy)));
    }

    function _initCode(
        IPoolManager manager,
        PoolKey calldata key,
        address curator,
        address clearinghouse,
        IReferenceOracle oracle,
        VennorTypes.Mandate calldata policy
    ) private view returns (bytes memory) {
        return bytes.concat(
            type(StrategyVault).creationCode, abi.encode(manager, key, curator, clearinghouse, oracle, policy, factory)
        );
    }
}
