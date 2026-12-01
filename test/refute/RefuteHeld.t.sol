// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowHookBase} from "test/FlowHook.t.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {VennorHook} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @dev Attacks the code withstood, kept as evidence. Orders are rested with the loosest
/// limits (any price) so only the hook's own pricing and gating protect the vaults.
contract RefuteHeldTest is FlowHookBase {
    function _spotValue(uint256 a0, uint256 a1) internal view returns (int256) {
        (uint160 s,) = _spot();
        return int256(FullMath.mulDiv(a0, _priceWad(s), WAD) + a1);
    }

    function _mine() internal view returns (int256) {
        return _spotValue(coin0.balanceOf(address(this)), coin1.balanceOf(address(this)));
    }

    function _claimValue(StrategyVault v) internal view returns (int256) {
        (uint256 c0, uint256 c1) = _claims(v);
        return _spotValue(c0, c1);
    }

    /// Two orders on opposite sides, filled back to back in one block by the same swapper
    /// (or by a curator trading against the peer's order): the round trip pays two fees.
    function test_oppositeOrdersRoundTripLosesTwoFees() public {
        _activateBoth();
        _next(12);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 600);
        _post(vault1, true, 2 ether, 1, deadline);
        _post(vault2, false, 4000e6, type(uint128).max, deadline);
        (uint160 s0,) = _spot();
        int256 me = _mine();
        int256 c1 = _claimValue(vault1);
        int256 c2 = _claimValue(vault2);
        _swapExact(false, int256(1 ether));
        _swapExact(true, -int256(1 ether));
        (uint160 s1,) = _spot();
        assertEq(s1, s0, "both legs filled by the orders; the curve never moved");
        int256 result = _mine() - me;
        emit log_named_decimal_int("round trip result (token1)", result, 6);
        emit log_named_decimal_int("vault1 claims change (token1)", _claimValue(vault1) - c1, 6);
        emit log_named_decimal_int("vault2 claims change (token1)", _claimValue(vault2) - c2, 6);
        assertLt(result, -int256(11e6), "about two 0.3% fees on 1 ether");
        assertGt(_claimValue(vault1) - c1, 0);
        assertGt(_claimValue(vault2) - c2, 0);
    }

    /// Repeated dust fills: rounding is in the swapper's favour by under one atom per fill.
    function test_dustFillsGainUnderOneAtomEach() public {
        _activateBoth();
        _next(12);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 600);
        _post(vault1, true, 1 ether, 1, deadline);
        _post(vault2, false, 4000e6, type(uint128).max, deadline);
        int256 me = _mine();
        int256 c1 = _claimValue(vault1);
        int256 c2 = _claimValue(vault2);
        uint256 rounds = 200;
        (uint160 s,) = _spot();
        uint256 atom0 = FullMath.mulDivRoundingUp(1, WAD, _priceWad(s));
        vm.recordLogs();
        for (uint256 i; i < rounds; ++i) {
            _swapExact(false, -1);
            _swapExact(true, -int256(atom0));
        }
        uint256 fills = FlowLogs.countTopic(vm.getRecordedLogs(), address(liquidityHook), VennorHook.OrderFilled.selector);
        int256 gain = _mine() - me;
        emit log_named_uint("dust fills", fills);
        emit log_named_int("attacker result over the dust fills (token1 atoms)", gain);
        emit log_named_int("vault1 claims change (token1 atoms)", _claimValue(vault1) - c1);
        emit log_named_int("vault2 claims change (token1 atoms)", _claimValue(vault2) - c2);
        assertLe(gain, int256(rounds * 2), "at most one token1 atom per fill");
        assertEq(fills, rounds * 2, "every dust swap filled an order");
        (uint256 left0,) = _claims(vault1);
        (, uint256 left1) = _claims(vault2);
        assertLt(left0, 1 ether, "the dust swaps did fill vault1's order");
        assertLt(left1, 4000e6, "the dust swaps did fill vault2's order");
    }

    /// JudgeGap with the price stranded above vault1's range: a free move back through empty
    /// ticks into vault1's range moves the reference no faster than 1 tick per second since
    /// the last backed observation.
    function test_freeMoveThroughEmptyTicksStaysRateLimited() public {
        _strandAboveVault1();
        (int24 markTick, uint48 observedAt,,) = _mark();
        _next(10);
        router.swap(
            pool,
            SwapParams(true, -int256(1000 ether), TickMath.getSqrtPriceAtTick(center + 300)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        _next(1);
        (, int24 refTick,) = liquidityHook.read();
        (, int24 spot) = _spot();
        uint256 elapsed = vm.getBlockTimestamp() - observedAt;
        int256 moved = int256(refTick) - int256(markTick);
        emit log_named_int("mark tick before the move", markTick);
        emit log_named_int("spot after the move", spot);
        emit log_named_int("reference one block later", refTick);
        emit log_named_uint("seconds since the last backed observation", elapsed);
        assertGt(int256(spot) - int256(markTick), int256(elapsed), "the free move went further than the clamp allows");
        assertEq(moved, int256(elapsed), "the reference stops at the clamp, one tick per second");
    }
}
