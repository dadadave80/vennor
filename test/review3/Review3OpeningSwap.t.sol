// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {OpeningFixture} from "test/refute/RefuteRound2Opening.t.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";

/// @dev Burns every unit of gas it is given.
contract GasBurnOracle {
    fallback() external {
        while (true) {}
    }
}

/// @dev Item 1: the swap that opens trading reads each Active vault's openable(), which reads the
/// vault's oracle. External-oracle pair (maxSpotDeviation 600) unless stated.
contract Review3OpeningSwapExternalTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function _selfReferenced() internal pure override returns (bool) {
        return false;
    }

    function _activateBoth() internal {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
    }

    function _open1Wei() external {
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    /// An oracle that burns all gas keeps the pool closed with PoolNotOpen; the opening attempt
    /// costs whatever gas it is sent. Only the pair's creator chooses the oracle.
    function test_Review3_gasBurningOracleCostsTheOpenerItsGasAndKeepsThePoolClosed() public {
        _activateBoth();
        vm.etch(address(refFeed), type(GasBurnOracle).runtimeCode);
        uint256[3] memory limits = [uint256(300_000), 1_000_000, 10_000_000];
        for (uint256 i; i < limits.length; ++i) {
            uint256 g = gasleft();
            (bool ok, bytes memory ret) = address(this).call{gas: limits[i]}(abi.encodeCall(this._open1Wei, ()));
            uint256 used = g - gasleft();
            console2.log("gas sent", limits[i], "gas used", used);
            assertFalse(ok);
            if (limits[i] >= 1_000_000) assertEq(keccak256(ret), keccak256(_notOpen()), "PoolNotOpen once the catch has gas");
            assertGt(used, limits[i] * 85 / 100, "the oracle burned nearly all of it");
        }
        assertFalse(_isOpen());
    }

    /// Once trading is open no swap reads a vault or the oracle: the same block, the next block's
    /// first swap, a filled swap, and a swap whose fill reverts.
    function test_Review3_afterTheOpeningNoSwapTouchesAVaultOrTheOracle() public {
        _activateBoth();
        vm.startStateDiffRecording();
        this._open1Wei();
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        uint256 touched;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            bool external_ = a.account == address(vault1) || a.account == address(vault2) || a.account == address(refFeed);
            if (external_) {
                ++touched;
                assertTrue(
                    a.kind == VmSafe.AccountAccessKind.StaticCall || a.kind == VmSafe.AccountAccessKind.Resume
                        || a.kind == VmSafe.AccountAccessKind.Extcodesize,
                    "the opening swap only reads vaults and the oracle"
                );
            }
        }
        assertGt(touched, 0, "the opening swap asked the vaults");

        // a resting order on vault1, sold to the opposite side
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.roll(vm.getBlockNumber() + 1);
        refFeed.set(QUOTE, currentTick, uint64(vm.getBlockTimestamp()));
        PairClearinghouse.Intent memory a1 = intent(true, true, 1 ether, 1990e6);
        a1.deadline = uint64(vm.getBlockTimestamp() + 600);
        clearing.openFlow(a1, signFlow(a1, MANAGER_KEY_1));

        _assertUntouched(false, -200e6, false, "filled, same block as openFlow");
        assertLt(core.allowance(address(vault1), address(liquidityHook), uint160(address(coin0))), 1 ether, "it filled");
        _assertUntouched(true, -0.05 ether, false, "same direction, same block");
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.roll(vm.getBlockNumber() + 1);
        _assertUntouched(false, -200e6, false, "filled, first swap of the next block");
        _assertUntouched(false, -200e6, true, "the fill reverts");
        // the oracle can now do anything without affecting swaps
        vm.etch(address(refFeed), type(GasBurnOracle).runtimeCode);
        _assertUntouched(true, -0.05 ether, false, "oracle burning gas");
    }

    function _assertUntouched(bool zeroForOne, int256 amount, bool failFill, string memory label) internal {
        if (failFill) vm.mockCallRevert(address(core), abi.encodeWithSelector(core.mint.selector), "boom");
        vm.startStateDiffRecording();
        vm.prank(ARB);
        router.swap(
            pool,
            SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        if (failFill) vm.clearMockedCalls();
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            bool callKind = a.kind == VmSafe.AccountAccessKind.Call || a.kind == VmSafe.AccountAccessKind.StaticCall
                || a.kind == VmSafe.AccountAccessKind.DelegateCall;
            if (!callKind) continue;
            assertTrue(a.account != address(vault1) && a.account != address(vault2), label);
            assertTrue(a.account != address(refFeed), label);
        }
    }
}

/// @dev Item 1 on the hook-referenced pair: the hook's read() re-entered from openable() before the
/// mark is written hands the vaults the value the mark then stores.
contract Review3OpeningSwapSelfTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function test_Review3_readDuringTheOpeningSwapEqualsTheStoredMark() public {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        vm.roll(vm.getBlockNumber() + 1);
        renewConsent(vm, vault1);
        renewConsent(vm, vault2);
        // The hook-referenced reference never ages while the pool is closed.
        (uint256 p, int24 t, uint64 at) = liquidityHook.read();
        assertEq(at, vm.getBlockTimestamp());
        assertEq(t, currentTick);
        // record the value each vault reads back from the hook inside the opening swap
        vm.startStateDiffRecording();
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        uint256 reads;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            if (a.account != address(liquidityHook) || a.kind != VmSafe.AccountAccessKind.StaticCall) continue;
            if (a.accessor != address(vault1) && a.accessor != address(vault2)) continue;
            ++reads;
        }
        assertEq(reads, 2, "each vault read the hook once");
        (int24 tick, uint48 observedAt, uint48 blockNumber, bool open) = liquidityHook.mark();
        assertTrue(open);
        assertEq(tick, t, "stored tick equals the value openable() saw");
        assertEq(observedAt, at, "stored time equals the value openable() saw");
        assertEq(blockNumber, vm.getBlockNumber());
        (uint256 p2, int24 t2, uint64 at2) = liquidityHook.read();
        assertEq(p2, p);
        assertEq(t2, t);
        assertEq(at2, at);
    }
}

/// @dev Item 1, the re-entered read() when the pool opens with no in-range liquidity: both vaults'
/// initial ranges lie above the creation price (a mandate the factory does not refuse). openable()
/// is handed (creation tick, now); the mark keeps its creation time because the block's mark is
/// written only when in-range liquidity backs it. The opening swap has to cross the empty ticks into
/// a range (the end-liquidity guard refuses anything else), and does so at no cost to any vault.
contract Review3OpeningEmptyRangeTest is OpeningFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    function _mandate(bool) internal view override returns (VennorTypes.Mandate memory m) {
        m = policy;
        m.initialLower = center + 120;
        m.initialUpper = center + 1320;
        m.maxIdleBps = 10000;
        m.minBaseValueBps = 0;
        m.maxBaseValueBps = 10000;
    }

    function test_Review3_anOpeningWithNoInRangeLiquidity() public {
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.roll(vm.getBlockNumber() + 1);
        renewConsent(vm, vault1);
        renewConsent(vm, vault2);
        assertEq(core.getLiquidity(pool.toId()), 0, "no range covers the creation price");
        (, int24 t, uint64 at) = liquidityHook.read();
        assertEq(at, vm.getBlockTimestamp(), "openable() is handed a fresh reference");
        // a dust swap cannot open: the guard refuses a swap that ends with no in-range liquidity
        vm.expectRevert(_hookError(IHooks.afterSwap.selector, VennorHook.LiquidityExhausted.selector));
        vm.prank(ARB);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        // a swap into the ranges opens trading
        vm.prank(ARB);
        router.swap(
            pool,
            SwapParams(false, -int256(10e6), TickMath.getSqrtPriceAtTick(center + 200)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        (int24 tick, uint48 observedAt,, bool open) = liquidityHook.mark();
        assertTrue(open);
        assertEq(tick, t);
        assertTrue(observedAt != at, "the stored mark keeps its creation time, unlike what openable() saw");
        (, , uint64 atAfter) = liquidityHook.read();
        assertEq(atAfter, observedAt);
    }
}
