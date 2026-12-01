// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {NativeFixture} from "test/helpers/NativeFixture.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorHook} from "src/VennorHook.sol";

/// @dev Every exported quantity comes from the measured call, its receipt or a ledger read.
/// Solvers in these deterministic Foundry fixtures are the calling test contracts.
abstract contract BenchmarkEvidence is NativeFixture {
    bytes32 internal openingState;
    bytes32 private constant TRANSFER = keccak256("Transfer(address,address,uint256)");

    struct Leg {
        uint256 nonce;
        uint256 sold;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
        uint256 fee;
        uint256 cost;
        uint256 before0;
        uint256 before1;
        uint256 after0;
        uint256 after1;
        uint128 liquidity;
    }

    struct Completion {
        uint256 price;
        uint256 matched0;
        uint256 matched1;
        bool crossing;
    }

    struct Movement {
        address token;
        address from;
        address to;
        uint256 amount;
    }

    struct Balances {
        uint256[2] a;
        uint256[2] b;
        uint256[2] solver;
        uint256[2] budget;
    }

    struct Measurement {
        bytes32 batchId;
        uint256 gasUsed;
        string id;
        string group;
        string producer;
    }

    /// @dev A leg's resting order: what the settlement call reports (FlowSettled, FlowClosed) and
    /// the open-and-fill logs recorded before it, which carry every OrderFilled.
    struct FlowLeg {
        bytes32 id;
        uint256 sell;
        uint256 buy;
        uint256 loss;
        bool settled;
        bool closed;
    }

    function setUp() public virtual override {
        super.setUp();
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        (uint256 b0, uint256 b1) = vault2.totalAssets();
        bytes32 nativeState = keccak256(
            abi.encode(
                vault1.poolId(),
                initialSqrtPrice,
                currentTick,
                policy,
                vault1.position(),
                vault2.position(),
                vault1.totalSupply(),
                vault2.totalSupply()
            )
        );
        openingState = keccak256(
            abi.encode(
                block.chainid,
                block.timestamp,
                nativeState,
                a0,
                a1,
                b0,
                b1,
                vault1.remainingBudgetQuote(),
                vault2.remainingBudgetQuote(),
                coin0.balanceOf(address(this)),
                coin1.balanceOf(address(this)),
                coin0.allowance(address(this), address(clearing)),
                coin1.allowance(address(this), address(clearing))
            )
        );
    }

    function _wallet(address owner) private view returns (uint256[2] memory) {
        return [coin0.balanceOf(owner), coin1.balanceOf(owner)];
    }

    function _balances() internal view returns (Balances memory s) {
        s.a = _wallet(address(vault1));
        s.b = _wallet(address(vault2));
        s.solver = _wallet(address(this));
        s.budget = [vault1.remainingBudgetQuote(), vault2.remainingBudgetQuote()];
    }

    function _readReceipt(Vm.Log[] memory logs, bytes32 batchId, VennorTypes.Intent[] memory intents)
        private
        view
        returns (Leg[] memory legs, Completion memory terminal, FlowLeg[] memory flows)
    {
        legs = new Leg[](intents.length);
        flows = new FlowLeg[](intents.length);
        uint256 count;
        bool completed;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.topics.length != 0 && entry.topics[0] == StrategyVault.FlowClosed.selector) {
                for (uint256 j; j < intents.length; ++j) {
                    if (entry.emitter != intents[j].vault) continue;
                    assertFalse(flows[j].closed, "second flow close");
                    flows[j].closed = true;
                    flows[j].id = entry.topics[1];
                    (flows[j].sell, flows[j].buy, flows[j].loss) = abi.decode(entry.data, (uint256, uint256, uint256));
                }
                continue;
            }
            if (entry.emitter != address(clearing)) continue;
            assertFalse(completed, "trailing clearinghouse event");
            assertEq(entry.topics[1], batchId);
            if (entry.topics[0] == PairClearinghouse.FlowSettled.selector) {
                assertLt(count, intents.length);
                assertEq(uint256(entry.topics[2]), uint256(uint160(intents[count].vault)));
                FlowLeg memory f = flows[count];
                assertTrue(f.closed && !f.settled, "flow settled without its close");
                assertEq(f.id, clearing.hashFlowIntent(intents[count]));
                (uint256 sell, uint256 buy) = abi.decode(entry.data, (uint256, uint256));
                assertEq(sell, f.sell);
                assertEq(buy, f.buy);
                flows[count].settled = true;
            } else if (entry.topics[0] == PairClearinghouse.VaultSettled.selector) {
                assertLt(count, intents.length);
                assertEq(uint256(entry.topics[2]), uint256(uint160(intents[count].vault)));
                legs[count] = abi.decode(entry.data, (Leg));
                assertEq(legs[count].nonce, intents[count].nonce);
                assertEq(legs[count].sold + flows[count].sell, intents[count].sellAmount);
                assertEq(legs[count].sold, legs[count].matchedSell + legs[count].residualSell);
                ++count;
            } else {
                assertEq(count, intents.length);
                if (intents.length == 1) {
                    assertEq(entry.topics[0], PairClearinghouse.SingleSettled.selector);
                    assertEq(uint256(entry.topics[2]), uint256(uint160(intents[0].vault)));
                    assertEq(uint256(entry.topics[3]), uint256(uint160(address(this))));
                    terminal.price = abi.decode(entry.data, (uint256));
                    assertEq(legs[0].matchedSell, 0);
                    assertEq(legs[0].matchedBuy, 0);
                } else {
                    assertEq(entry.topics[0], PairClearinghouse.BatchSettled.selector);
                    assertEq(uint256(entry.topics[2]), uint256(uint160(address(this))));
                    terminal = abi.decode(entry.data, (Completion));
                    assertEq(legs[0].matchedSell, legs[1].matchedBuy);
                    assertEq(legs[1].matchedSell, legs[0].matchedBuy);
                    assertEq(terminal.matched0, intents[0].sellToken0 ? legs[0].matchedSell : legs[0].matchedBuy);
                    assertEq(terminal.matched1, intents[0].sellToken0 ? legs[0].matchedBuy : legs[0].matchedSell);
                }
                completed = true;
            }
        }
        assertTrue(completed, "missing completion");
        assertEq(terminal.price, QUOTE);
        for (uint256 j; j < flows.length; ++j) assertEq(flows[j].closed, flows[j].settled, "flow close without settlement");
    }

    /// @dev Every OrderFilled for the vault in the open-and-fill window, summed, is what the settlement credited.
    function _checkFills(Vm.Log[] memory logs, VennorTypes.Intent memory intent_, FlowLeg memory f)
        private
        view
    {
        uint256 sold;
        uint256 bought;
        uint256 opened;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (e.topics.length == 0) continue;
            if (e.emitter == address(liquidityHook) && e.topics[0] == VennorHook.OrderFilled.selector) {
                assertEq(uint256(e.topics[1]), uint256(uint160(intent_.vault)), "fill for another vault");
                (uint256 s, uint256 b) = abi.decode(e.data, (uint256, uint256));
                sold += s;
                bought += b;
            } else if (e.emitter == address(clearing) && e.topics[0] == PairClearinghouse.FlowOpened.selector) {
                assertEq(e.topics[1], f.id);
                assertEq(uint256(e.topics[2]), uint256(uint160(intent_.vault)));
                ++opened;
            }
        }
        assertEq(opened, 1, "one flow opened in the window");
        assertGt(sold, 0, "no fill in the window");
        assertEq(sold, f.sell);
        assertEq(bought, f.buy);
    }

    function _checkTransfers(
        Vm.Log[] memory logs,
        VennorTypes.Intent[] memory intents,
        Leg[] memory legs,
        Balances memory beforeState,
        Balances memory afterState
    ) private view {
        Movement[] memory expected = new Movement[](4 * legs.length);
        for (uint256 i; i < legs.length; ++i) {
            address v = intents[i].vault;
            address sold = intents[i].sellToken0 ? address(coin0) : address(coin1);
            address bought = intents[i].sellToken0 ? address(coin1) : address(coin0);
            Leg memory l = legs[i];
            if (l.matchedSell != 0) expected[4 * i] = Movement(sold, v, intents[1 - i].vault, l.matchedSell);
            expected[4 * i + 1] = Movement(sold, v, address(this), l.residualSell);
            expected[4 * i + 2] = Movement(bought, address(this), v, l.residualBuy);
            expected[4 * i + 3] = Movement(address(coin1), v, address(this), l.fee);
        }
        int256[2][3] memory deltas;
        uint256[2][2] memory withdrawn;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if ((e.emitter != address(coin0) && e.emitter != address(coin1)) || e.topics[0] != TRANSFER) continue;
            address from = address(uint160(uint256(e.topics[1])));
            address to = address(uint160(uint256(e.topics[2])));
            uint256 amount = abi.decode(e.data, (uint256));
            uint256 token = e.emitter == address(coin0) ? 0 : 1;
            address[3] memory accounts = [address(vault1), address(vault2), address(this)];
            for (uint256 j; j < accounts.length; ++j) {
                if (from == accounts[j]) deltas[j][token] -= int256(amount);
                if (to == accounts[j]) deltas[j][token] += int256(amount);
            }
            if (from == address(core) || to == address(core)) {
                address vault = from == address(core) ? to : from;
                assertTrue(
                    vault == address(vault1) || (legs.length == 2 && vault == address(vault2)),
                    "unexpected manager flow"
                );
                if (from == address(core)) withdrawn[vault == address(vault1) ? 0 : 1][token] += amount;
                continue;
            }
            bool found;
            for (uint256 j; j < expected.length; ++j) {
                Movement memory m = expected[j];
                if (amount != 0 && m.token == e.emitter && m.from == from && m.to == to && m.amount == amount) {
                    expected[j].amount = 0;
                    found = true;
                    break;
                }
            }
            assertTrue(found, "unexpected trade transfer");
        }
        for (uint256 i; i < expected.length; ++i) assertEq(expected[i].amount, 0, "missing trade transfer");
        for (uint256 k; k < 2; ++k) {
            assertEq(int256(beforeState.a[k]) + deltas[0][k], int256(afterState.a[k]));
            assertEq(int256(beforeState.b[k]) + deltas[1][k], int256(afterState.b[k]));
            assertEq(int256(beforeState.solver[k]) + deltas[2][k], int256(afterState.solver[k]));
        }
        for (uint256 i; i < legs.length; ++i) {
            uint256[2] memory idle = i == 0 ? beforeState.a : beforeState.b;
            assertEq(legs[i].before0, idle[0] + withdrawn[i][0]);
            assertEq(legs[i].before1, idle[1] + withdrawn[i][1]);
            StrategyVault v = StrategyVault(intents[i].vault);
            (uint256 a0, uint256 a1) = v.totalAssets();
            assertEq(legs[i].after0, a0);
            assertEq(legs[i].after1, a1);
            assertEq(legs[i].cost, beforeState.budget[i] - afterState.budget[i]);
            assertEq(legs[i].liquidity, v.position().liquidity);
            assertEq(v.position().lower, intents[i].lower);
            assertEq(v.position().upper, intents[i].upper);
            assertEq(v.positionEpoch(), intents[i].positionEpoch + 1);
            assertTrue(clearing.nonceUsed(address(v), legs[i].nonce));
        }
    }

    function _amount(string memory id, string memory key, uint256 n) private {
        vm.serializeString(id, key, vm.toString(n));
    }

    function _leg(string memory id, string memory suffix, VennorTypes.Intent memory intent_, Leg memory leg)
        private
    {
        StrategyVault v = StrategyVault(intent_.vault);
        vm.serializeBool(id, string.concat("sellToken0", suffix), intent_.sellToken0);
        _amount(id, string.concat("sold", suffix), leg.sold);
        _amount(id, string.concat("matchedSell", suffix), leg.matchedSell);
        _amount(id, string.concat("matchedBuy", suffix), leg.matchedBuy);
        _amount(id, string.concat("residualSell", suffix), leg.residualSell);
        _amount(id, string.concat("residualBuy", suffix), leg.residualBuy);
        _amount(id, string.concat("explicitFee", suffix, "Quote"), leg.fee);
        _amount(id, string.concat("before", suffix, "0"), leg.before0);
        _amount(id, string.concat("before", suffix, "1"), leg.before1);
        _amount(id, string.concat("after", suffix, "0"), leg.after0);
        _amount(id, string.concat("after", suffix, "1"), leg.after1);
        _amount(id, string.concat("chargedCost", suffix, "Quote"), leg.cost);
        _amount(id, string.concat("remainingBudget", suffix, "Quote"), v.remainingBudgetQuote());
        vm.serializeInt(id, string.concat("lower", suffix), v.position().lower);
        vm.serializeInt(id, string.concat("upper", suffix), v.position().upper);
        _amount(id, string.concat("liquidity", suffix), leg.liquidity);
        vm.serializeUint(id, string.concat("positionEpoch", suffix), v.positionEpoch());
    }

    function _record(Measurement memory m, VennorTypes.Intent[] memory intents, Balances memory beforeState)
        internal
        returns (Leg[] memory legs, Completion memory terminal)
    {
        FlowLeg[] memory flows;
        (legs, terminal, flows) = _record(m, intents, beforeState, new Vm.Log[](0));
        assertFalse(flows[0].settled, "unexpected flow");
    }

    /// @dev `fillLogs` is the recorded open-and-fill window before the measured call; empty when no flow ran.
    function _record(
        Measurement memory m,
        VennorTypes.Intent[] memory intents,
        Balances memory beforeState,
        Vm.Log[] memory fillLogs
    ) internal returns (Leg[] memory legs, Completion memory terminal, FlowLeg[] memory flows) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (legs, terminal, flows) = _readReceipt(logs, m.batchId, intents);
        bool flowRan = flows[0].settled;
        assertEq(flowRan, fillLogs.length != 0, "fill window without a settled flow");
        if (flowRan) {
            assertEq(intents.length, 1, "flow scenario is single");
            _checkFills(fillLogs, intents[0], flows[0]);
        }
        Balances memory afterState = _balances();
        _checkTransfers(logs, intents, legs, beforeState, afterState);
        string memory run = vm.envOr("VENNOR_RUN_ID", string(""));
        if (bytes(run).length == 0) return (legs, terminal, flows);
        string memory id = m.id;
        string memory path = string.concat("evidence/", id, ".json");
        require(!vm.exists(path), "benchmark output already exists");
        vm.serializeString(id, "id", id);
        vm.serializeString(id, "runId", run);
        _amount(id, "chainId", block.chainid);
        _amount(id, "blockTimestamp", block.timestamp);
        bytes memory rawLogs = abi.encode(logs);
        vm.serializeBytes(id, "recordedLogsAbi", rawLogs);
        vm.serializeBytes32(id, "logDigest", keccak256(rawLogs));
        _amount(id, "beforeBudgetAQuote", beforeState.budget[0]);
        if (legs.length == 2) _amount(id, "beforeBudgetBQuote", beforeState.budget[1]);
        vm.serializeString(id, "producer", m.producer);
        vm.serializeString(id, "executionMode", legs.length == 1 ? "single" : "paired");
        vm.serializeString(id, "comparisonGroup", m.group);
        vm.serializeBytes32(id, "openingStateDigest", openingState);
        bytes32[] memory objectives = new bytes32[](intents.length);
        uint256[2] memory externalSold;
        uint256 grossBase;
        for (uint256 i; i < intents.length; ++i) {
            objectives[i] = clearing.hashIntent(intents[i]);
            externalSold[intents[i].sellToken0 ? 0 : 1] += legs[i].residualSell;
            // The signed size, so readers check sold + flowSell against it rather than against itself.
            grossBase += intents[i].sellToken0 ? intents[i].sellAmount : intents[i].sellAmount * 1e18 / terminal.price;
            _leg(id, i == 0 ? "A" : "B", intents[i], legs[i]);
        }
        if (flowRan) {
            _amount(id, "flowSellA", flows[0].sell);
            _amount(id, "flowBuyA", flows[0].buy);
            _amount(id, "flowLossAQuote", flows[0].loss);
            vm.serializeBytes32(id, "flowId", flows[0].id);
            vm.serializeBytes32(id, "flowIntentDigest", clearing.hashFlowIntent(intents[0]));
            bytes memory rawFills = abi.encode(fillLogs);
            vm.serializeBytes(id, "flowLogsAbi", rawFills);
            vm.serializeBytes32(id, "flowLogDigest", keccak256(rawFills));
        }
        vm.serializeBytes32(id, "objectiveDigests", objectives);
        vm.serializeString(id, "evidenceLevel", "local-canonical-core-synthetic-quotes");
        vm.serializeString(id, "tokenScope", "total-vault-entitlement");
        vm.serializeString(id, "gasScope", "clearinghouse-call-execution-only");
        vm.serializeUint(id, "gasUsed", m.gasUsed);
        // FlowSettled and the vault's FlowClosed join VaultSettled and the completion event.
        vm.serializeUint(id, "settlementLogCount", legs.length + 1 + (flowRan ? 2 : 0));
        vm.serializeBool(id, "transfersReconciled", true);
        vm.serializeBool(id, "ledgerReconciled", true);
        vm.serializeBool(id, "crossingEnabled", terminal.crossing);
        vm.serializeBytes32(id, "batchId", m.batchId);
        _amount(id, "priceWad", terminal.price);
        _amount(id, "grossRequestedBase0", grossBase);
        _amount(id, "matched0", terminal.matched0);
        _amount(id, "matched1", terminal.matched1);
        _amount(id, "externalSold0", externalSold[0]);
        _amount(id, "externalSold1", externalSold[1]);
        _amount(id, "solverBefore0", beforeState.solver[0]);
        _amount(id, "solverBefore1", beforeState.solver[1]);
        _amount(id, "solverAfter0", afterState.solver[0]);
        _amount(id, "solverAfter1", afterState.solver[1]);
        vm.serializeAddress(id, "solver", address(this));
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
        vm.writeJson(vm.serializeBool(id, "success", true), path);
    }
}
