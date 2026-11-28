// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture} from "./helpers/NativeFixture.sol";
import {PairClearinghouse} from "../src/PairClearinghouse.sol";
import {VennorTypes} from "../src/VennorTypes.sol";

/// @notice Local canonical-core execution with synthetic solver quotes. Gas is
/// gasleft() around the clearinghouse call, excluding transaction intrinsic gas,
/// signature generation, fixture deployment and UI work. Each case has a fresh
/// identical setUp. Do not call this a live-market savings measurement.
contract BenchmarkTest is NativeFixture {
    bytes32 private fixtureOpeningState;

    function setUp() public override {
        super.setUp();
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        (uint256 b0, uint256 b1) = vault2.totalAssets();
        bytes32 nativeState = keccak256(abi.encode(
            vault1.poolId(), initialSqrtPrice, currentTick, policy,
            vault1.position(), vault2.position(), vault1.totalSupply(), vault2.totalSupply()
        ));
        fixtureOpeningState = keccak256(abi.encode(
            block.chainid, block.timestamp, nativeState, a0, a1, b0, b1,
            vault1.remainingBudgetQuote(), vault2.remainingBudgetQuote(),
            coin0.balanceOf(address(this)), coin1.balanceOf(address(this)),
            coin0.allowance(address(this), address(clearing)), coin1.allowance(address(this), address(clearing))
        ));
    }

    function testBenchmarkCrossed() public { _record(true, false); }
    function testBenchmarkCrossingDisabled() public { _record(false, false); }
    function testBenchmarkSameDirectionEnabled() public { _record(true, true); }
    function testBenchmarkSameDirectionDisabled() public { _record(false, true); }

    function _record(bool crossing, bool sameDirection) private {
        (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) = pair();
        if (sameDirection) b = intent(false, true, 0.5 ether, 995e6);
        bytes memory sa = sign(a, MANAGER_KEY_1);
        bytes memory sb = sign(b, MANAGER_KEY_2);
        PairClearinghouse.FillPlan memory fill = crossing ? crossedFill()
            : PairClearinghouse.FillPlan(false, 1994e6, 0.7976 ether, 0, 0);
        if (sameDirection) fill = PairClearinghouse.FillPlan(crossing, 1994e6, 997e6, 0, 0);
        (uint256 beforeA0, uint256 beforeA1) = vault1.totalAssets();
        (uint256 beforeB0, uint256 beforeB1) = vault2.totalAssets();
        uint256 startGas = gasleft();
        bytes32 batchId = clearing.execute(a, b, sa, sb, fill);
        uint256 gasUsed = startGas - gasleft();
        (uint256 afterA0, uint256 afterA1) = vault1.totalAssets();
        (uint256 afterB0, uint256 afterB1) = vault2.totalAssets();
        string memory id = crossing ? "crossed" : "crossing-disabled";
        if (sameDirection) id = crossing ? "same-direction-enabled" : "same-direction-disabled";
        string memory result;
        vm.serializeString(id, "id", id);
        vm.serializeBytes32(id, "openingStateDigest", fixtureOpeningState);
        bytes32[] memory objectives = new bytes32[](2);
        objectives[0] = clearing.hashIntent(a);
        objectives[1] = clearing.hashIntent(b);
        vm.serializeBytes32(id, "objectiveDigests", objectives);
        vm.serializeString(id, "evidenceLevel", "local-canonical-core-synthetic-quotes");
        vm.serializeString(id, "comparisonGroup", sameDirection ? "same-direction-1-plus-0.5-v1" : "weth-usdc-1-vs-0.8-v1");
        vm.serializeString(id, "grossRequestedBase0", sameDirection ? "1500000000000000000" : "1800000000000000000");
        vm.serializeString(id, "tokenScope", "total-vault-entitlement");
        vm.serializeBool(id, "crossingEnabled", crossing);
        vm.serializeBool(id, "success", true);
        vm.serializeBytes32(id, "batchId", batchId);
        vm.serializeUint(id, "gasUsed", gasUsed);
        vm.serializeString(id, "gasScope", "clearinghouse-call-execution-only");
        vm.serializeString(id, "priceWad", vm.toString(QUOTE));
        vm.serializeString(id, "matched0", crossing && !sameDirection ? "800000000000000000" : "0");
        vm.serializeString(id, "matched1", crossing && !sameDirection ? "1600000000" : "0");
        vm.serializeString(id, "externalSold0", sameDirection ? "1500000000000000000" : crossing ? "200000000000000000" : "1000000000000000000");
        vm.serializeString(id, "externalSold1", crossing || sameDirection ? "0" : "1600000000");
        vm.serializeInt(id, "initialLower", policy.initialLower);
        vm.serializeInt(id, "initialUpper", policy.initialUpper);
        vm.serializeAddress(id, "poolManager", address(core));
        vm.serializeAddress(id, "hook", address(liquidityHook));
        vm.serializeAddress(id, "clearinghouse", address(clearing));
        vm.serializeAddress(id, "vaultA", address(vault1));
        vm.serializeAddress(id, "vaultB", address(vault2));
        vm.serializeAddress(id, "token0", address(coin0));
        vm.serializeAddress(id, "token1", address(coin1));
        vm.serializeBytes32(id, "poolId", vault1.poolId());
        vm.serializeString(id, "beforeA0", vm.toString(beforeA0));
        vm.serializeString(id, "beforeA1", vm.toString(beforeA1));
        vm.serializeString(id, "beforeB0", vm.toString(beforeB0));
        vm.serializeString(id, "beforeB1", vm.toString(beforeB1));
        vm.serializeString(id, "afterA0", vm.toString(afterA0));
        vm.serializeString(id, "afterA1", vm.toString(afterA1));
        vm.serializeString(id, "afterB0", vm.toString(afterB0));
        vm.serializeString(id, "afterB1", vm.toString(afterB1));
        vm.serializeString(id, "chargedCostAQuote", vm.toString(policy.sessionBudgetQuote - vault1.remainingBudgetQuote()));
        vm.serializeString(id, "chargedCostBQuote", vm.toString(policy.sessionBudgetQuote - vault2.remainingBudgetQuote()));
        vm.serializeString(id, "remainingBudgetAQuote", vm.toString(vault1.remainingBudgetQuote()));
        vm.serializeString(id, "remainingBudgetBQuote", vm.toString(vault2.remainingBudgetQuote()));
        VennorTypes.Position memory pa = vault1.position();
        VennorTypes.Position memory pb = vault2.position();
        vm.serializeInt(id, "lowerA", pa.lower);
        vm.serializeInt(id, "upperA", pa.upper);
        vm.serializeInt(id, "lowerB", pb.lower);
        vm.serializeInt(id, "upperB", pb.upper);
        vm.serializeString(id, "liquidityA", vm.toString(pa.liquidity));
        vm.serializeString(id, "liquidityB", vm.toString(pb.liquidity));
        vm.serializeUint(id, "positionEpochA", vault1.positionEpoch());
        result = vm.serializeUint(id, "positionEpochB", vault2.positionEpoch());
        vm.writeJson(result, string.concat("evidence/", id, ".json"));
        emit log_named_uint(crossing ? "Crossed execution gas" : "Crossing-disabled execution gas", gasUsed);
        emit log_named_uint("Vault A cost (quote atoms)", policy.sessionBudgetQuote - vault1.remainingBudgetQuote());
        emit log_named_uint("Vault B cost (quote atoms)", policy.sessionBudgetQuote - vault2.remainingBudgetQuote());
    }
}
