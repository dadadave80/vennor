// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";

contract ClearinghouseDeployer is FactoryBound {
    constructor(address factory_) FactoryBound(factory_) {}

    function deploy(bytes32 salt, IPoolManager manager) external onlyFactory returns (PairClearinghouse) {
        return PairClearinghouse(Create2.deploy(0, salt, _initCode(manager)));
    }

    function predict(bytes32 salt, IPoolManager manager) external view returns (address) {
        return Create2.computeAddress(salt, keccak256(_initCode(manager)));
    }

    function _initCode(IPoolManager manager) private view returns (bytes memory) {
        return bytes.concat(type(PairClearinghouse).creationCode, abi.encode(manager, factory));
    }
}
