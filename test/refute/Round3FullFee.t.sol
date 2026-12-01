// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {CapPairFixture} from "test/refute/RefuteRound2Hook.t.sol";
import {NativeTestToken} from "test/helpers/NativeFixture.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

/// @dev The hook's fill gate at the top of the fee range. v4 accepts a static LP fee up to 1,000,000
/// pips (100%), so a hand-built hook-referenced pair at that fee can be initialised (the factory's
/// own rule only sets a floor of 100). fill() returns no delta when key.fee >= 1,000,000, before it
/// would divide by PIPS - fee; the swap then goes to the curve. One pip lower the same order fills.
/// The gate is not visible in the swap's outcome: without it an exact-input fill at a zero net rate
/// computes no output and returns no delta, and an exact-output swap is refused by v4 at this fee.
/// So the 100% test also asserts that the swap never reads the resting vault's allowance, which
/// fill() does only past the gate; the control one pip lower reads it once.
abstract contract FillGateBase is CapPairFixture, IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    function _id(bool zero) internal view returns (uint256) {
        return uint160(address(zero ? coin0 : coin1));
    }

    /// @dev Escrows token1 claims for vault1 and rests its order with the hook, as openFlow does.
    function _postToken1Order(uint256 amount) internal {
        coin1.mint(address(this), amount);
        core.unlock(abi.encode(address(vault1), pool.currency1, amount));
        vm.startPrank(address(vault1));
        core.approve(address(liquidityHook), _id(false), amount);
        liquidityHook.postOrder(false, type(uint128).max, uint64(vm.getBlockTimestamp() + 600));
        vm.stopPrank();
    }

    function _sell0(int256 amount) internal returns (BalanceDelta) {
        return router.swap(
            pool, SwapParams(true, amount, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), ""
        );
    }

    /// @dev Opens trading, rests vault1's 5,000 token1 order and has a swapper sell 1 token0 into it
    /// in the same block (the mark is fresh). `allowanceReads` is how many times the swap must read
    /// an ERC-6909 allowance from the PoolManager: fill() reads the resting vault's allowance only
    /// after its gate.
    function _swapIntoTheOrder(uint64 allowanceReads)
        internal
        returns (BalanceDelta d, uint256 claim0, uint256 claim1, bool active, uint160 before, uint160 afterSwap)
    {
        _next(1);
        _sell0(-1e9);
        (,,, bool open) = liquidityHook.mark();
        assertTrue(open, "trading open");
        _postToken1Order(5000e6);
        (before,) = _spot();
        vm.expectCall(address(core), abi.encodeWithSelector(bytes4(keccak256("allowance(address,address,uint256)"))), allowanceReads);
        d = _sell0(-1 ether);
        (afterSwap,) = _spot();
        claim0 = core.balanceOf(address(vault1), _id(true));
        claim1 = core.balanceOf(address(vault1), _id(false));
        (active,,,) = liquidityHook.orders(0);
    }
}

contract Round3FullFeeFillGateTest is FillGateBase {
    function _fee() internal pure override returns (uint24) {
        return 1_000_000;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function test_noFillAtAHundredPercentPoolFee() public {
        (BalanceDelta d, uint256 claim0, uint256 claim1, bool active, uint160 before, uint160 afterSwap) =
            _swapIntoTheOrder(0);
        assertEq(claim0, 0, "vault1 bought no token0");
        assertEq(claim1, 5000e6, "vault1's token1 order is untouched");
        assertTrue(active, "the order still rests");
        assertEq(d.amount0(), -1 ether, "the swapper pays its whole input");
        assertEq(d.amount1(), 0, "and the curve's 100% fee leaves it nothing");
        assertEq(afterSwap, before, "the curve does not move");
    }

    /// @dev Exact output never reaches the curve at a 100% fee: v4 refuses it.
    function test_exactOutputAtAHundredPercentPoolFeeReverts() public {
        _next(1);
        _sell0(-1e9);
        _postToken1Order(5000e6);
        SwapParams memory p = SwapParams(true, 100e6, TickMath.MIN_SQRT_PRICE + 1);
        vm.expectRevert(bytes4(keccak256("InvalidFeeForExactOut()")));
        router.swap(pool, p, PoolSwapTest.TestSettings(false, false), "");
    }
}

contract Round3NearFullFeeFillGateTest is FillGateBase {
    function _fee() internal pure override returns (uint24) {
        return 999_999;
    }

    function _spacing() internal pure override returns (int24) {
        return 60;
    }

    function test_oneHundredthOfABpUnderTheTopTheOrderFills() public {
        (BalanceDelta d, uint256 claim0, uint256 claim1,,,) = _swapIntoTheOrder(1);
        emit log_named_uint("vault1 token0 claims after the swap", claim0);
        emit log_named_uint("vault1 token1 claims after the swap", claim1);
        emit log_named_int("swapper token1 received", d.amount1());
        assertEq(claim0, 1 ether, "the whole input, fee included, goes to vault1");
        assertLt(claim1, 5000e6, "vault1's order sold token1");
    }
}
