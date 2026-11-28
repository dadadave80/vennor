// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {PoolDonateTest} from "v4-core/src/test/PoolDonateTest.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorTypes} from "src/VennorTypes.sol";

contract VennorReferenceSequenceTest is NativeFixture {
    address private constant TRANSFEREE = address(0xDADA);
    string private referenceJson;

    function test_nativeHistoryMatchesIndependentRationalModel() public {
        referenceJson = vm.readFile("model/native_history.json");
        checkpoint("active", vault1);
        PoolDonateTest router = new PoolDonateTest(core);
        coin0.approve(address(router), 137_000_000_000_017);
        coin1.approve(address(router), 1_000_003);
        router.donate(pool, 137_000_000_000_017, 1_000_003, "");
        checkpoint("accrued", vault1);
        checkpoint("peer", vault2);

        coin0.transfer(address(vault1), 37_000_000_000_013);
        coin1.transfer(address(vault1), 700_019);
        checkpoint("directDonation", vault1);
        manage(1, 19);
        checkpoint("firstFee", vault1);
        vm.prank(investor1);
        vault1.transfer(TRANSFEREE, uint256(1 ether) / 3 + 17);
        checkpoint("firstFee", vault1);
        manage(2, 31);
        checkpoint("secondFee", vault1);
        withdraw("exit1", TRANSFEREE);
        withdraw("exit2", investor1);
        withdraw("exit3", investor1);
        assertEq(uint256(vault1.phase()), uint256(VennorTypes.Phase.Closed));
        checkpoint("peer", vault2);
    }

    function manage(uint256 nonce, uint256 fee) private {
        vm.warp(vm.getBlockTimestamp() + policy.minRebalanceInterval);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        PairClearinghouse.Intent memory a = intent(true, true, 0, 0);
        a.nonce = nonce;
        a.lower = policy.initialLower;
        a.upper = policy.initialUpper;
        clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(0, fee));
    }

    function withdraw(string memory step, address holder) private {
        uint256 shares = value(step, "shares");
        uint256 before0 = coin0.balanceOf(holder);
        uint256 before1 = coin1.balanceOf(holder);
        vm.prank(holder);
        (uint256 paid0, uint256 paid1) = vault1.exit(shares, holder, 0, 0);
        assertEq(paid0, value(step, "paid0"), step);
        assertEq(paid1, value(step, "paid1"), step);
        assertEq(coin0.balanceOf(holder) - before0, paid0, step);
        assertEq(coin1.balanceOf(holder) - before1, paid1, step);
        checkpoint(step, vault1);
    }

    function checkpoint(string memory step, StrategyVault vault) private view {
        (uint256 a0, uint256 a1) = vault.totalAssets();
        assertEq(a0, value(step, "assets0"), step);
        assertEq(a1, value(step, "assets1"), step);
        assertEq(vault.remainingBudgetQuote(), value(step, "budget"), step);
        assertEq(vault.position().liquidity, value(step, "liquidity"), step);
        assertEq(coin0.balanceOf(address(vault)), value(step, "idle0"), step);
        assertEq(coin1.balanceOf(address(vault)), value(step, "idle1"), step);
        assertEq(vault.totalSupply(), value(step, "supply"), step);
    }

    function value(string memory step, string memory field) private view returns (uint256) {
        return vm.parseUint(vm.parseJsonString(referenceJson, string.concat(".", step, ".", field)));
    }
}
