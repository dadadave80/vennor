// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {VennorHook} from "src/VennorHook.sol";
import {FactoryBound} from "src/deploy/FactoryBound.sol";

contract HookDeployer is FactoryBound {
    constructor(address factory_) FactoryBound(factory_) {}

    function deploy(bytes32 salt, IPoolManager manager) external onlyFactory returns (VennorHook) {
        return VennorHook(Create2.deploy(0, salt, _initCode(manager)));
    }

    function predict(bytes32 salt, IPoolManager manager) external view returns (address) {
        return Create2.computeAddress(salt, keccak256(_initCode(manager)));
    }

    function _initCode(IPoolManager manager) private view returns (bytes memory) {
        return bytes.concat(type(VennorHook).creationCode, abi.encode(manager, factory));
    }
}
