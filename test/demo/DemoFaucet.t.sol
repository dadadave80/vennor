// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DemoFaucet} from "src/demo/DemoFaucet.sol";
import {VennorDemoToken} from "src/demo/UnichainFixtures.sol";

contract DemoFaucetTest is Test {
    uint256 constant DRIP = 5 ether;
    uint256 constant ETH_DRIP = 0.001 ether;

    address minter = makeAddr("minter");
    address operator = makeAddr("operator");
    address stranger = makeAddr("stranger");
    VennorDemoToken vdb;
    VennorDemoToken vda;

    function setUp() public {
        vm.chainId(1301);
        vm.warp(1_800_000_000);
        vdb = new VennorDemoToken("VDB", minter);
        vda = new VennorDemoToken("VDA", minter);
    }

    function _faucet(uint256 _ethAmount, uint256 _fund, uint256 _float) internal returns (DemoFaucet f) {
        f = new DemoFaucet(IERC20(address(vdb)), IERC20(address(vda)), DRIP, DRIP, _ethAmount, operator);
        vm.startPrank(minter, minter);
        vdb.mint(address(f), _fund);
        vda.mint(address(f), _fund);
        vm.stopPrank();
        vm.deal(address(f), _float);
    }

    function test_amountsReportTheConfiguredDrip() public {
        DemoFaucet f = _faucet(ETH_DRIP, 0, 0);
        (uint256 a0, uint256 a1, uint256 eth) = f.amounts();
        assertEq(a0, DRIP);
        assertEq(a1, DRIP);
        assertEq(eth, ETH_DRIP);
        assertEq(f.owner(), operator);
    }

    function test_aNonMinterDripsBothTokensInOneCall() public {
        DemoFaucet f = _faucet(0, 100 ether, 0);
        vm.prank(stranger, stranger);
        vm.expectRevert(VennorDemoToken.NotMinter.selector);
        vda.mint(stranger, 1);
        assertEq(f.nextDripAt(stranger), 0, "a fresh address can drip now");

        vm.expectEmit(address(f));
        emit DemoFaucet.Dripped(stranger, DRIP, DRIP, 0);
        vm.prank(stranger, stranger);
        f.drip();
        assertEq(vdb.balanceOf(stranger), DRIP);
        assertEq(vda.balanceOf(stranger), DRIP);
        assertEq(vdb.balanceOf(address(f)), 100 ether - DRIP);
        assertEq(vda.balanceOf(address(f)), 100 ether - DRIP);
        assertEq(f.nextDripAt(stranger), block.timestamp + 24 hours);
    }

    function test_cooldownRevertsWithTheNextDripTimeUntilItElapses() public {
        DemoFaucet f = _faucet(0, 100 ether, 0);
        vm.prank(stranger, stranger);
        f.drip();
        uint64 nextAt = uint64(block.timestamp + 24 hours);

        vm.prank(stranger, stranger);
        vm.expectRevert(abi.encodeWithSelector(DemoFaucet.DripCooldown.selector, nextAt));
        f.drip();
        vm.warp(nextAt - 1);
        vm.prank(stranger, stranger);
        vm.expectRevert(abi.encodeWithSelector(DemoFaucet.DripCooldown.selector, nextAt));
        f.drip();

        // Each address has its own cooldown.
        vm.prank(minter, minter);
        f.drip();

        vm.warp(nextAt);
        vm.prank(stranger, stranger);
        f.drip();
        assertEq(vda.balanceOf(stranger), 2 * DRIP);
        assertEq(f.nextDripAt(stranger), nextAt + 24 hours);
    }

    function test_emptyFaucetReverts() public {
        DemoFaucet f = _faucet(0, 0, 0);
        vm.prank(stranger, stranger);
        vm.expectRevert(abi.encodeWithSelector(DemoFaucet.FaucetEmpty.selector));
        f.drip();

        // One token short of a full drip is empty too, and the cooldown does not start.
        vm.startPrank(minter, minter);
        vdb.mint(address(f), DRIP);
        vda.mint(address(f), DRIP - 1);
        vm.stopPrank();
        vm.prank(stranger, stranger);
        vm.expectRevert(DemoFaucet.FaucetEmpty.selector);
        f.drip();
        assertEq(f.nextDripAt(stranger), 0);

        vm.prank(minter, minter);
        vda.mint(address(f), 1);
        vm.prank(stranger, stranger);
        f.drip();
        vm.prank(minter, minter);
        vm.expectRevert(DemoFaucet.FaucetEmpty.selector);
        f.drip();
    }

    function test_ethForwardIsPaidOnlyBelowTheThreshold() public {
        DemoFaucet f = _faucet(ETH_DRIP, 100 ether, 1 ether);
        vm.expectEmit(address(f));
        emit DemoFaucet.Dripped(stranger, DRIP, DRIP, ETH_DRIP);
        vm.prank(stranger, stranger);
        f.drip();
        assertEq(stranger.balance, ETH_DRIP);

        address low = makeAddr("low");
        vm.deal(low, 0.0005 ether - 1);
        vm.prank(low, low);
        f.drip();
        assertEq(low.balance, 0.0005 ether - 1 + ETH_DRIP);

        address funded = makeAddr("funded");
        vm.deal(funded, 0.0005 ether);
        vm.expectEmit(address(f));
        emit DemoFaucet.Dripped(funded, DRIP, DRIP, 0);
        vm.prank(funded, funded);
        f.drip();
        assertEq(funded.balance, 0.0005 ether);
        assertEq(vda.balanceOf(funded), DRIP);
        assertEq(address(f).balance, 1 ether - 2 * ETH_DRIP);
    }

    function test_ethForwardIsSkippedWhenOffOrUnfunded() public {
        DemoFaucet off = _faucet(0, 100 ether, 1 ether);
        vm.prank(stranger, stranger);
        off.drip();
        assertEq(stranger.balance, 0);
        assertEq(address(off).balance, 1 ether);

        DemoFaucet dry = _faucet(ETH_DRIP, 100 ether, ETH_DRIP - 1);
        address other = makeAddr("other");
        vm.prank(other, other);
        dry.drip();
        assertEq(other.balance, 0);
        assertEq(vdb.balanceOf(other), DRIP, "tokens still pay without the ETH float");
    }

    function test_onlyTheOwnerTopsUpAndWithdraws() public {
        DemoFaucet f = _faucet(ETH_DRIP, 100 ether, 0);
        vm.deal(stranger, 1 ether);
        vm.prank(stranger, stranger);
        (bool ok,) = address(f).call{value: 1 ether}("");
        assertTrue(ok, "anyone tops up the ETH float");

        vm.startPrank(stranger, stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        f.withdraw(IERC20(address(vda)), stranger, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        f.withdrawEth(payable(stranger), 1);
        vm.stopPrank();

        vm.startPrank(operator, operator);
        f.withdraw(IERC20(address(vda)), operator, 40 ether);
        f.withdrawEth(payable(operator), 0.4 ether);
        vm.stopPrank();
        assertEq(vda.balanceOf(operator), 40 ether);
        assertEq(operator.balance, 0.4 ether);
        assertEq(address(f).balance, 0.6 ether);
    }

    function test_contractCallersAreRefused() public {
        DemoFaucet f = _faucet(ETH_DRIP, 100 ether, 1 ether);
        DripRelay relay = new DripRelay();
        vm.prank(stranger, stranger);
        vm.expectRevert(DemoFaucet.EoaOnly.selector);
        relay.drip(f);

        // A child created in the same transaction has no code yet and is still refused.
        vm.prank(stranger, stranger);
        vm.expectRevert(DemoFaucet.EoaOnly.selector);
        new DripRelayChild(f);
        assertEq(vda.balanceOf(address(f)), 100 ether);
        assertEq(address(f).balance, 1 ether);
    }
}

contract DripRelay {
    function drip(DemoFaucet _f) external {
        _f.drip();
    }
}

contract DripRelayChild {
    constructor(DemoFaucet _f) {
        _f.drip();
    }
}
