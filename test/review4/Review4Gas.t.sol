// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {console2} from "forge-std/console2.sol";

contract Review4GasTest is OpeningFixture {
    function _go() internal {
        vm.warp(policy.depositClose);
        _consent(true, vm.getBlockTimestamp() + 1 hours);
        _consent(false, vm.getBlockTimestamp() + 1 hours);
        vault1.activate(1);
        vault2.activate(1);
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function test_gasOpening() public {
        _go();
        vm.prank(ARB);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("opening swap, gas", g);
    }

    function test_gasStranger() public {
        _go();
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        vm.warp(vm.getBlockTimestamp() + 12);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(ARB);
        uint256 g = gasleft();
        router.swap(pool, SwapParams(true, -0.01 ether, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("stranger first swap of a later block, gas", g);
        vm.prank(ARB);
        g = gasleft();
        router.swap(pool, SwapParams(false, -int256(20e6), TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), "");
        g -= gasleft();
        console2.log("stranger second swap same block, gas", g);
    }
}
