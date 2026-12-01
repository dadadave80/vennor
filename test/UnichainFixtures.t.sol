// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {VennorDemoToken} from "src/demo/UnichainFixtures.sol";

contract UnichainFixturesTest is Test {
    function test_onlyTheMinterMintsAndMintsTheExactAmount() public {
        vm.chainId(1301);
        address minter = makeAddr("minter");
        address swapper = makeAddr("swapper");
        VennorDemoToken token = new VennorDemoToken("VDA", minter);
        assertEq(token.minter(), minter);
        assertEq(token.balanceOf(minter), 200 ether);

        vm.prank(swapper);
        vm.expectRevert(VennorDemoToken.NotMinter.selector);
        token.mint(swapper, 1 ether);
        // The deployer is not the minter either.
        vm.expectRevert(VennorDemoToken.NotMinter.selector);
        token.mint(address(this), 1 ether);
        assertEq(token.totalSupply(), 200 ether);

        uint256 amount = 12_345_678_901_234_567_891;
        vm.prank(minter);
        token.mint(swapper, amount);
        assertEq(token.balanceOf(swapper), amount);
        assertEq(token.balanceOf(minter), 200 ether);
        assertEq(token.totalSupply(), 200 ether + amount);
    }
}
