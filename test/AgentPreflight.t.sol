// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {AgentPreflight} from "script/AgentPreflight.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

contract AgentPreflightTest is NativeFixture {
    function testFuzz_previewMatchesNativeSingleSettlement(bool sell0, uint32 feeSeed) public {
        uint256 fee = bound(feeSeed, 0, 5e6);
        uint256 sold = sell0 ? 1 ether : 1600e6;
        uint256 gross = sell0 ? 1990e6 : 0.79 ether;
        PairClearinghouse.Intent memory leg = intent(true, sell0, sold, gross);
        AgentPreflight viewModel = new AgentPreflight();
        AgentPreflight.Result memory expected = viewModel.preview(vault1, leg.lower, leg.upper, sell0, sold, gross, fee);
        uint256 beforeBudget = vault1.remainingBudgetQuote();
        clearing.executeSingle(leg, sign(leg, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(gross, fee));
        (uint256 amount0, uint256 amount1) = vault1.totalAssets();
        assertEq(expected.assets0, amount0);
        assertEq(expected.assets1, amount1);
        assertEq(expected.idle0, coin0.balanceOf(address(vault1)));
        assertEq(expected.idle1, coin1.balanceOf(address(vault1)));
        assertEq(expected.liquidity, vault1.position().liquidity);
        assertEq(expected.charged, beforeBudget - vault1.remainingBudgetQuote());
    }
}
