// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";

contract PairClearinghouseTest is Test {
    PoolManager internal manager;
    PairClearinghouse internal clearinghouse;

    function setUp() public {
        manager = new PoolManager(address(this));
        clearinghouse = new PairClearinghouse(manager, address(this));
    }

    function testUnlockCallbackAuthenticatesPoolManager() public {
        vm.expectRevert(PairClearinghouse.Unauthorized.selector);
        clearinghouse.unlockCallback("");
    }

    function testPairCannotBeConfiguredByStranger() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(PairClearinghouse.Unauthorized.selector);
        clearinghouse.registerPair(address(1), address(2));
    }
}
