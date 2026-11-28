// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {CrossingMath} from "../src/CrossingMath.sol";

contract CrossingMathTest is Test {
    function testMixedDecimals() public pure {
        (uint256 m0, uint256 m1) = CrossingMath.cross(2 ether, 1000e6, 2e9);
        assertEq(m0, 0.5 ether);
        assertEq(m1, 1000e6);
    }

    function testSaturatesAffordableAmountWithoutOverflow() public pure {
        uint256 largest = type(uint256).max;
        (uint256 m0, uint256 m1) = CrossingMath.cross(largest, largest, 1);
        assertEq(m0, largest);
        assertEq(m1, largest / 1e18 + 1);
    }

    function testZeroPriceRejected() public {
        vm.expectRevert(CrossingMath.InvalidPrice.selector);
        this.cross(1, 1, 0);
    }

    function cross(uint256 a, uint256 b, uint256 p) external pure returns (uint256, uint256) {
        return CrossingMath.cross(a, b, p);
    }

    function testIndependentPythonFixtures() public view {
        string memory json = vm.readFile("model/fixtures.json");
        assertTrue(vm.keyExistsJson(json, ".cases[0].name"));
        for (uint256 i; ; ++i) {
            string memory prefix = string.concat(".cases[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, string.concat(prefix, ".name"))) break;
            uint256 a = vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".amount0")));
            uint256 b = vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".amount1")));
            uint256 p = vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".quoteWad")));
            (uint256 m0, uint256 m1) = CrossingMath.cross(a, b, p);
            assertEq(m0, vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".expected.matched0"))));
            assertEq(m1, vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".expected.matched1"))));
            assertEq(a - m0, vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".expected.residual0"))));
            assertEq(b - m1, vm.parseUint(vm.parseJsonString(json, string.concat(prefix, ".expected.residual1"))));
        }
    }

    function testFuzzBoundedAndMaximal(uint256 a, uint256 b, uint256 p) public pure {
        p = bound(p, 1, type(uint128).max);
        a = bound(a, 0, type(uint128).max);
        b = bound(b, 0, type(uint128).max);
        (uint256 m0, uint256 m1) = CrossingMath.cross(a, b, p);
        assertLe(m0, a);
        assertLe(m1, b);
        assertEq(m1, (m0 * p + 1e18 - 1) / 1e18);
        if (m0 < a) assertGt(((m0 + 1) * p + 1e18 - 1) / 1e18, b);
    }
}
