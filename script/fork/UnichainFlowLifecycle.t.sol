// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IERC6909Claims} from "v4-core/src/interfaces/external/IERC6909Claims.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {DeployUnichainDemo} from "script/DeployUnichainDemo.s.sol";
import {DemoLifecycle, IUniversalRouter} from "script/DemoLifecycle.s.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {GasAcceptance} from "test/helpers/GasAcceptance.sol";

/// @dev Only the fork runner selects this test directory. The demo pair is deployed with its hook
/// as reference, and every lifecycle stage runs through the scripts the public run broadcasts,
/// against the canonical PoolManager, Universal Router and Permit2 at the fixed block.
contract UnichainFlowLifecycleTest is GasAcceptance {
    using PoolIdLibrary for PoolKey;

    address constant MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    address constant ROUTER = 0xDf38F24fE153761634Be942F9d859f3DBA857E95;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    /// @dev A key made up for this simulation; it controls nothing on any network.
    uint256 constant PAYER_KEY = uint256(keccak256("Vennor Unichain Sepolia fork demo payer"));
    uint256 constant FILL_IN = 1 ether;

    DemoLifecycle internal demo;
    VennorHook internal hook;
    StrategyVault internal vaultA;
    StrategyVault internal vaultB;
    PairClearinghouse internal clearing;
    PoolKey internal key;
    address internal payer;

    function setUp() public view {
        assertEq(block.chainid, 1301);
        assertEq(block.number, 69041742);
        assertEq(MANAGER.codehash, 0x7c5e10e0bd8580e13b48751e4cd7db6315577488d0f76b20bc6c8bcbe2646dc0);
        assertEq(ROUTER.codehash, 0x720d9135098a0523fe949d8dcdedb90da7b1c46195b6fe2e888c943c789488b5);
        assertEq(PERMIT2.codehash, 0x6df9d9804d74bce5ad57c8145936ec9cdb3d91a655da68b9b1b1c4ea8e001433);
    }

    function test_hookReferencedFlowLifecycleThroughUniversalRouter() public {
        _deploy();

        _next(30 minutes + 1);
        vm.recordLogs();
        demo.activate();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = i == 0 ? vaultA : vaultB;
            assertEq(_count(logs, address(v), StrategyVault.OpenApproved.selector), 1, "each curator approves");
            assertEq(_count(logs, address(v), StrategyVault.Activated.selector), 1, "activated");
            assertEq(uint8(v.phase()), uint8(VennorTypes.Phase.Active));
            assertEq(v.openConsentUntil(), vm.getBlockTimestamp() + 1 hours);
        }
        assertEq(_count(logs, address(hook), VennorHook.TradingOpened.selector), 0);

        _next(1);
        vm.recordLogs();
        demo.swap(true, 1 ether);
        logs = vm.getRecordedLogs();
        assertEq(_count(logs, address(hook), VennorHook.TradingOpened.selector), 1, "the first swap opens trading");
        assertEq(_count(logs, address(hook), VennorHook.OrderFilled.selector), 0);
        emit log_named_int("fork flow spot tick after the first swap", _tick());

        _next(61);
        assertGt(vm.getBlockTimestamp(), hook.openedAt(), "the FlowIntent starts after the opening second");
        vm.recordLogs();
        demo.openFlow();
        logs = vm.getRecordedLogs();
        assertEq(_count(logs, address(clearing), PairClearinghouse.FlowOpened.selector), 1, "clearinghouse FlowOpened");
        assertEq(_count(logs, address(vaultA), StrategyVault.FlowOpened.selector), 1, "vault FlowOpened");
        assertEq(_count(logs, address(hook), VennorHook.OrderPosted.selector), 1, "order rests");
        (bool open, bool sellToken0,, uint256 sellStart, uint256 priceWad, bytes32 flowId) = vaultA.flow();
        assertTrue(open && sellToken0);
        emit log_named_bytes32("fork flow id", flowId);
        emit log_named_uint("fork flow sell atoms", sellStart);
        emit log_named_uint("fork flow reference price wad", priceWad);

        uint256 sold;
        uint256 bought;
        for (uint256 i; i < 2; ++i) {
            _next(2);
            (uint256 s, uint256 b) = _fill(i == 0 ? 1_000_000 : 0, i == 0 ? "fork fill gas 1000000" : "fork fill gas forge");
            sold += s;
            bought += b;
        }

        _next(2);
        uint256 budget = vaultA.remainingBudgetQuote();
        vm.recordLogs();
        demo.settle();
        logs = vm.getRecordedLogs();
        (uint256 flowSell, uint256 flowBuy) = _flowSettled(logs);
        assertEq(flowSell, sold, "flowSell is the sum of OrderFilled.sold");
        assertEq(flowBuy, bought, "flowBuy is the sum of OrderFilled.bought");
        assertEq(_count(logs, address(vaultA), StrategyVault.FlowClosed.selector), 1, "the settlement closes the flow");
        assertEq(_count(logs, address(clearing), PairClearinghouse.VaultSettled.selector), 1);
        (open,,,,,) = vaultA.flow();
        assertFalse(open);
        assertEq(vaultA.positionEpoch(), 2);
        emit log_named_uint("fork flow settle charged wei", budget - vaultA.remainingBudgetQuote());
        emit log_named_uint("fork flow sell filled atoms", flowSell);
        emit log_named_uint("fork flow buy filled atoms", flowBuy);

        vm.recordLogs();
        demo.exit();
        logs = vm.getRecordedLogs();
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = i == 0 ? vaultA : vaultB;
            assertEq(_count(logs, address(v), StrategyVault.Redeemed.selector), 1, "exit");
            assertEq(v.totalSupply(), 0);
            assertEq(uint8(v.phase()), uint8(VennorTypes.Phase.Closed));
        }
        emit log_string("fork flow exit both vaults closed");
    }

    // ------------------------------- Amendment 2.1, acceptance tests 1 to 3, Universal Router

    /// @dev The fill stage's swap, a full fill of one order whose buy-side claim slot was seeded at
    /// open. The twin is the same state with the order cleared. Gas values are the execution gas
    /// given to the router call: no 21,000 intrinsic, no calldata.
    function test_gasAcceptanceUniversalRouterFullFill() public {
        _deploy();
        _next(30 minutes + 1);
        demo.activate();
        _next(1);
        demo.swap(true, 1 ether);
        _next(61);
        demo.openFlow();
        _next(2);
        vm.startPrank(payer);
        IERC20(Currency.unwrap(key.currency1)).approve(PERMIT2, type(uint256).max);
        IAllowanceTransfer(PERMIT2).approve(
            Currency.unwrap(key.currency1), ROUTER, type(uint160).max, uint48(vm.getBlockTimestamp() + 1 days)
        );
        vm.stopPrank();
        uint256 order = vm.snapshotState();
        vm.prank(address(vaultA));
        hook.clearOrder();
        uint256 twin = vm.snapshotState();
        Acceptance memory a = _acceptance(order, twin, address(hook));
        _assertAcceptance("Universal Router 2.1.x", "full fill, one order", "seeded at open", a);
        assertTrue(a.fills, "the order fills with ample gas");
    }

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        uint256 claims = IPoolManager(MANAGER).balanceOf(address(vaultA), key.currency0.toId());
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(DemoLifecycle.ExactInputSingleParams(key, false, uint128(FILL_IN), 0, 0, ""));
        params[1] = abi.encode(key.currency1, FILL_IN);
        params[2] = abi.encode(key.currency0, uint256(0));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x0f)), params);
        vm.prank(payer);
        try IUniversalRouter(ROUTER).execute{gas: gasLimit}(hex"10", inputs, vm.getBlockTimestamp() + 600) {
            ok = true;
        } catch {}
        filled = IPoolManager(MANAGER).balanceOf(address(vaultA), key.currency0.toId()) != claims;
    }

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    function _deploy() internal {
        payer = vm.rememberKey(PAYER_KEY);
        // The hook salt search outgrows the forked block's gas limit; deployment cost is not under test.
        vm.pauseGasMetering();
        (, address h) = new DeployUnichainDemo().run();
        vm.resumeGasMetering();
        hook = VennorHook(h);
        vaultA = StrategyVault(hook.vaults(0));
        vaultB = StrategyVault(hook.vaults(1));
        clearing = PairClearinghouse(vaultA.clearinghouse());
        key = vaultA.poolKey();
        assertEq(vaultA.oracle(), h, "vault A reads the hook");
        assertEq(vaultB.oracle(), h, "vault B reads the hook");
        assertEq(hook.registeredOracle(), h);
        assertEq(vaultA.curator(), payer);
        assertEq(vaultB.curator(), payer);
        assertEq(vaultA.mandate().maxSpotDeviation, 29);
        assertEq(address(key.hooks), h);
        assertEq(vaultA.poolManager(), MANAGER);
        emit log_named_address("fork flow hook", h);
        emit log_named_address("fork flow vault A", address(vaultA));
        emit log_named_address("fork flow vault B", address(vaultB));
        emit log_named_bytes32("fork flow pool ID", PoolId.unwrap(key.toId()));
        vm.setEnv("VENNOR_HOOK", vm.toString(h));
        demo = new DemoLifecycle();
    }

    /// @dev One fill stage: the order absorbs the whole swap, so the curve is untouched.
    function _fill(uint256 gasLimit, string memory label) internal returns (uint256 sold, uint256 bought) {
        vm.recordLogs();
        demo.fillSwap(FILL_IN, gasLimit);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hook) && logs[i].topics[0] == VennorHook.OrderFilled.selector) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(vaultA));
                (sold, bought) = abi.decode(logs[i].data, (uint256, uint256));
                ++count;
            }
        }
        assertEq(count, 1, "OrderFilled");
        assertEq(bought, FILL_IN, "a full exact-input fill pays the vault the whole input");
        _assertClaimTransfer(logs, address(vaultA), address(0), key.currency0.toId(), sold);
        _assertClaimTransfer(logs, address(0), address(vaultA), key.currency1.toId(), bought);
        count = 0;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != MANAGER || logs[i].topics[0] != IPoolManager.Swap.selector) continue;
            assertEq(logs[i].topics[1], PoolId.unwrap(key.toId()));
            assertEq(address(uint160(uint256(logs[i].topics[2]))), ROUTER, "swap sent by the Universal Router");
            (int128 amount0, int128 amount1) = abi.decode(logs[i].data, (int128, int128));
            assertEq(amount0, 0, "a full fill leaves the curve untouched");
            assertEq(amount1, 0, "a full fill leaves the curve untouched");
            ++count;
        }
        assertEq(count, 1, "one PoolManager Swap event");
        emit log_named_uint(string.concat(label, " sold atoms"), sold);
        emit log_named_uint(string.concat(label, " bought atoms"), bought);
    }

    function _assertClaimTransfer(Vm.Log[] memory logs, address from, address to, uint256 id, uint256 amount)
        internal
        view
    {
        uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory e = logs[i];
            if (
                e.emitter != MANAGER || e.topics[0] != IERC6909Claims.Transfer.selector
                    || address(uint160(uint256(e.topics[1]))) != from || address(uint160(uint256(e.topics[2]))) != to
            ) continue;
            (address caller, uint256 value) = abi.decode(e.data, (address, uint256));
            assertEq(caller, address(hook), "the hook moves the vault's claims");
            assertEq(uint256(e.topics[3]), id);
            assertEq(value, amount);
            ++count;
        }
        assertEq(count, 1, "one ERC-6909 claim transfer each way");
    }

    function _flowSettled(Vm.Log[] memory logs) internal view returns (uint256 flowSell, uint256 flowBuy) {
        uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(clearing) || logs[i].topics[0] != PairClearinghouse.FlowSettled.selector) {
                continue;
            }
            assertEq(address(uint160(uint256(logs[i].topics[2]))), address(vaultA));
            (flowSell, flowBuy) = abi.decode(logs[i].data, (uint256, uint256));
            ++count;
        }
        assertEq(count, 1, "FlowSettled");
    }

    function _count(Vm.Log[] memory logs, address emitter, bytes32 topic) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == emitter && logs[i].topics.length != 0 && logs[i].topics[0] == topic) ++n;
        }
    }

    function _tick() internal view returns (int24 tick) {
        (, tick,,) = StateLibrary.getSlot0(IPoolManager(MANAGER), key.toId());
    }

    function _next(uint256 elapsed) internal {
        vm.warp(vm.getBlockTimestamp() + elapsed);
        vm.roll(vm.getBlockNumber() + 1);
    }
}
