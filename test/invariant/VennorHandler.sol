// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";

/// @dev Only the fixture mints tokens; the handler funds all donations, trades and fees from its own wallet.
contract VennorHandler is NativeFixture {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for *;

    struct Assets {
        uint256 base;
        uint256 quote;
    }
    uint256 public recentActions;
    uint256[10] public attempts;
    uint256[10] public successes;
    uint256[2] public ghostEpoch;
    uint256[2] public ghostBudget;
    uint256[2] public nextNonce;
    uint256[2][2] private ghostShares;
    VennorTypes.Phase[2] private ghostPhase;
    PoolSwapTest private router;

    // One byte per call retains the last 32 action IDs and whether each made a transition.
    modifier recordAction(uint256 index) {
        uint256 before = successes[index];
        ++attempts[index];
        _;
        recentActions = (recentActions << 8) | (index + 1) | (successes[index] > before ? 0x80 : 0);
    }

    function setUp() public override {
        require(address(core) == address(0), "already initialized");
        _setUpSeeded();
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        for (uint256 i; i < 2; ++i) {
            ghostShares[i][i] = 1 ether;
            ghostBudget[i] = policy.sessionBudgetQuote;
            nextNonce[i] = 1;
        }
    }

    function getVault(uint256 i) public view returns (StrategyVault) {
        return i == 0 ? vault1 : vault2;
    }

    function _holder(uint256 j) private view returns (address) {
        return j == 0 ? investor1 : investor2;
    }

    function _key(uint256 i) private pure returns (uint256) {
        return i == 0 ? MANAGER_KEY_1 : MANAGER_KEY_2;
    }

    function _assets(uint256 i) private view returns (Assets memory a) {
        (a.base, a.quote) = getVault(i).totalAssets();
    }

    function _mark(Assets memory a) private pure returns (uint256) {
        return a.base * QUOTE / 1e18 + a.quote;
    }

    function _active(uint256 i) private view returns (bool) {
        return ghostPhase[i] == VennorTypes.Phase.Active;
    }

    function _advance() private {
        uint256 timestamp = vm.getBlockTimestamp() + policy.minRebalanceInterval + 1;
        vm.warp(timestamp);
        refFeed.set(QUOTE, currentTick, uint64(timestamp));
    }

    function _native(uint256 i, VennorTypes.Position memory p) private view returns (uint128 liquidity) {
        (liquidity,,) =
            IPoolManager(address(core)).getPositionInfo(pool.toId(), address(getVault(i)), p.lower, p.upper, 0);
    }

    function activate(uint256 seed) external recordAction(0) {
        uint256 i = seed & 1;
        if (ghostPhase[i] != VennorTypes.Phase.Setup) return;
        _advance();
        getVault(i).activate(1);
        ++ghostEpoch[i];
        ghostPhase[i] = VennorTypes.Phase.Active;
        ++successes[0];
    }

    function swap(uint256 seed) external recordAction(1) {
        if (!_active(0) && !_active(1)) return;
        uint256[2] memory liquidity = [uint256(vault1.position().liquidity), uint256(vault2.position().liquidity)];
        Assets[2] memory beforeAssets = [_assets(0), _assets(1)];
        bool sell0 = seed & 1 == 0;
        uint256 totalBase = (_active(0) ? beforeAssets[0].base : 0) + (_active(1) ? beforeAssets[1].base : 0);
        uint256 amount = totalBase / (10_000 + (seed >> 1) % 10_000);
        if (!sell0) amount = amount * QUOTE / 1e18;
        BalanceDelta delta = router.swap(
            pool,
            SwapParams(sell0, -int256(amount), sell0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        assertEq(sell0 ? delta.amount0() : delta.amount1(), -int256(amount));
        // No initialized tick is crossed by these small swaps. Principal and LP fees accrue pro rata to active liquidity.
        for (uint256 i; i < 2; ++i) {
            Assets memory afterAssets = _assets(i);
            int256 share = int256(liquidity[i]);
            int256 total = int256(liquidity[0] + liquidity[1]);
            assertApproxEqAbs(
                int256(afterAssets.base) - int256(beforeAssets[i].base), -int256(delta.amount0()) * share / total, 5
            );
            assertApproxEqAbs(
                int256(afterAssets.quote) - int256(beforeAssets[i].quote), -int256(delta.amount1()) * share / total, 5
            );
        }
        ++successes[1];
    }

    function _intent(uint256 i, bool sell0, uint256 quoteAtoms, uint256 seed)
        private
        view
        returns (PairClearinghouse.Intent memory a)
    {
        uint256 baseAtoms = quoteAtoms * 1e18 / QUOTE;
        a = intent(i == 0, sell0, sell0 ? baseAtoms : quoteAtoms, sell0 ? quoteAtoms : baseAtoms);
        a.nonce = nextNonce[i];
        int24 shift = int24(int256((seed >> 3) % 3) - 1) * 60;
        a.lower = policy.initialLower + shift;
        a.upper = policy.initialUpper + shift;
    }

    function _checkLeg(
        uint256 i,
        PairClearinghouse.Intent memory a,
        Assets memory beforeAssets,
        VennorTypes.Position memory oldPosition,
        uint256 fee
    ) private {
        Assets memory result = _assets(i);
        uint256 expectedBase = a.sellToken0 ? beforeAssets.base - a.sellAmount : beforeAssets.base + a.minBuyAmount;
        uint256 expectedQuote =
            (a.sellToken0 ? beforeAssets.quote + a.minBuyAmount : beforeAssets.quote - a.sellAmount) - fee;
        // One remove/add rounds token entitlement down. No rounding bound is shared across vaults.
        assertApproxEqAbs(result.base, expectedBase, 2);
        assertApproxEqAbs(result.quote, expectedQuote, 2);
        uint256 beforeValue = _mark(beforeAssets);
        uint256 afterValue = _mark(result);
        uint256 loss = beforeValue > afterValue ? beforeValue - afterValue : 0;
        ghostBudget[i] -= loss > fee ? loss : fee;
        ++ghostEpoch[i];
        ++nextNonce[i];
        if (oldPosition.lower != a.lower) assertEq(_native(i, oldPosition), 0);
        assertEq(getVault(i).position().lower, a.lower);
        assertEq(getVault(i).position().upper, a.upper);
    }

    function paired(uint256 seed) external recordAction(2) {
        if (!_active(0) || !_active(1)) return;
        _advance();
        Assets[2] memory beforeAssets = [_assets(0), _assets(1)];
        uint256 size = (beforeAssets[0].quote < beforeAssets[1].quote ? beforeAssets[0].quote : beforeAssets[1].quote)
            / (10_000 + (seed >> 4) % 10_000);
        if (size < 2 || ghostBudget[0] < 15 || ghostBudget[1] < 15) return;
        bool sell0 = seed & 2 == 0;
        bool same = seed & 4 != 0;
        PairClearinghouse.Intent memory a = _intent(0, sell0, size, seed);
        PairClearinghouse.Intent memory b = _intent(1, same ? sell0 : !sell0, size / 2, seed >> 1);
        uint256 matchA = same ? 0 : b.sellAmount;
        uint256 feeA = 1 + (seed >> 8) % 5;
        uint256 feeB = (seed >> 12) % 5;
        PairClearinghouse.FillPlan memory fill =
            PairClearinghouse.FillPlan(true, a.minBuyAmount - matchA, same ? b.minBuyAmount : 0, feeA, feeB);
        VennorTypes.Position memory oldA = vault1.position();
        VennorTypes.Position memory oldB = vault2.position();
        executePair(a, b, fill);
        _checkLeg(0, a, beforeAssets[0], oldA, feeA);
        _checkLeg(1, b, beforeAssets[1], oldB, feeB);
        ++successes[2];
    }

    function single(uint256 seed) external recordAction(3) {
        uint256 i = seed & 1;
        if (!_active(i) || ghostBudget[i] < 15) return;
        _advance();
        Assets memory beforeAssets = _assets(i);
        uint256 size = beforeAssets.quote / (10_000 + (seed >> 3) % 10_000);
        if (size == 0) return;
        Assets memory peer = _assets(1 - i);
        PairClearinghouse.Intent memory a = _intent(i, seed & 2 == 0, size, seed);
        uint256 fee = 1 + (seed >> 8) % 5;
        VennorTypes.Position memory old = getVault(i).position();
        clearing.executeSingle(a, sign(a, _key(i)), PairClearinghouse.SingleFillPlan(a.minBuyAmount, fee));
        _checkLeg(i, a, beforeAssets, old, fee);
        assertEq(keccak256(abi.encode(peer)), keccak256(abi.encode(_assets(1 - i))));
        ++successes[3];
    }

    function donate(uint256 seed) external recordAction(4) {
        uint256 i = seed & 1;
        if (ghostPhase[i] == VennorTypes.Phase.Closed) return;
        bool base = seed & 2 == 0;
        Assets memory beforeAssets = _assets(i);
        uint256 amount = 1 + (seed >> 2) % 50;
        (base ? coin0 : coin1).transfer(address(getVault(i)), amount);
        Assets memory afterAssets = _assets(i);
        assertEq(afterAssets.base, beforeAssets.base + (base ? amount : 0));
        assertEq(afterAssets.quote, beforeAssets.quote + (base ? 0 : amount));
        ++successes[4];
    }

    function transferShares(uint256 seed) external recordAction(5) {
        uint256 i = seed & 1;
        uint256 j = ghostShares[i][0] > ghostShares[i][1] ? 0 : 1;
        uint256 shares = ghostShares[i][j] / (2 + (seed >> 1) % 8);
        if (shares == 0) return;
        Assets memory beforeAssets = _assets(i);
        vm.prank(_holder(j));
        getVault(i).transfer(_holder(1 - j), shares);
        ghostShares[i][j] -= shares;
        ghostShares[i][1 - j] += shares;
        assertEq(keccak256(abi.encode(beforeAssets)), keccak256(abi.encode(_assets(i))));
        ++successes[5];
    }

    function cancel(uint256 seed) external recordAction(6) {
        uint256 i = seed & 1;
        vm.prank(curatorAddress(i == 0));
        clearing.cancelNonce(address(getVault(i)), nextNonce[i]++);
        ++successes[6];
    }

    function replay(uint256 seed) external recordAction(7) {
        uint256 i = seed & 1;
        if (nextNonce[i] == 1) return;
        PairClearinghouse.Intent memory a = _intent(i, true, 1, seed);
        a.nonce = 1 + (seed >> 1) % (nextNonce[i] - 1);
        bytes memory sig = sign(a, _key(i));
        vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
        clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(a.minBuyAmount, 0));
        ++successes[7];
    }

    function partialExit(uint256 seed) external recordAction(8) {
        uint256 i = seed & 1;
        if (getVault(i).totalSupply() < 1e16) return;
        uint256 j = ghostShares[i][0] > ghostShares[i][1] ? 0 : 1;
        _exit(i, j, ghostShares[i][j] / (2 + (seed >> 1) % 8));
        ++successes[8];
    }

    function finalExit(uint256 seed) external recordAction(9) {
        uint256 i = seed & 1;
        if (!_active(i) || ghostEpoch[i] < 2) return;
        for (uint256 j; j < 2; ++j) {
            if (ghostShares[i][j] != 0) _exit(i, j, ghostShares[i][j]);
        }
        ghostPhase[i] = VennorTypes.Phase.Closed;
        ++successes[9];
    }

    function _principal(VennorTypes.Position memory pos, uint128 liquidity) private view returns (Assets memory a) {
        if (liquidity == 0) return a;
        (uint160 spot,,,) = IPoolManager(address(core)).getSlot0(pool.toId());
        uint160 lower = TickMath.getSqrtPriceAtTick(pos.lower);
        uint160 upper = TickMath.getSqrtPriceAtTick(pos.upper);
        if (spot < upper) a.base = SqrtPriceMath.getAmount0Delta(spot > lower ? spot : lower, upper, liquidity, false);
        if (spot > lower) {
            a.quote = SqrtPriceMath.getAmount1Delta(lower, spot < upper ? spot : upper, liquidity, false);
        }
    }

    function _exit(uint256 i, uint256 j, uint256 shares) private {
        Assets memory beforeAssets = _assets(i);
        uint256 supply = ghostShares[i][0] + ghostShares[i][1];
        address holder = _holder(j);
        uint256 wallet0 = coin0.balanceOf(holder);
        uint256 wallet1 = coin1.balanceOf(holder);
        VennorTypes.Position memory pos = getVault(i).position();
        uint128 removed = uint128(uint256(pos.liquidity) * shares / supply);
        Assets memory principal = _principal(pos, pos.liquidity);
        Assets memory payout = _principal(pos, removed);
        // Entitlement less principal is the idle wallet plus its uncollected fees.
        payout.base += (beforeAssets.base - principal.base) * shares / supply;
        payout.quote += (beforeAssets.quote - principal.quote) * shares / supply;
        vm.prank(holder);
        (uint256 amount0, uint256 amount1) = getVault(i).exit(shares, holder, 0, 0);
        assertEq(amount0, payout.base);
        assertEq(amount1, payout.quote);
        assertEq(getVault(i).position().liquidity, pos.liquidity - removed);
        assertEq(coin0.balanceOf(holder), wallet0 + amount0);
        assertEq(coin1.balanceOf(holder), wallet1 + amount1);
        Assets memory rest = _assets(i);
        assertApproxEqAbs(rest.base + amount0, beforeAssets.base, 2);
        assertApproxEqAbs(rest.quote + amount1, beforeAssets.quote, 2);
        if (shares == supply) {
            assertEq(rest.base, 0);
            assertEq(rest.quote, 0);
        }
        ghostShares[i][j] -= shares;
        ghostBudget[i] = ghostBudget[i] * (supply - shares) / supply;
        ++ghostEpoch[i];
    }

    function assertState() external view {
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = getVault(i);
            assertEq(uint256(v.phase()), uint256(ghostPhase[i]));
            assertEq(v.positionEpoch(), ghostEpoch[i]);
            assertEq(v.remainingBudgetQuote(), ghostBudget[i]);
            assertEq(v.balanceOf(investor1), ghostShares[i][0]);
            assertEq(v.balanceOf(investor2), ghostShares[i][1]);
            assertEq(v.totalSupply(), ghostShares[i][0] + ghostShares[i][1]);
            VennorTypes.Position memory pos = v.position();
            assertEq(_native(i, pos), pos.liquidity);
            assertEq(pos.liquidity > 0, _active(i));
            VennorTypes.HookContext memory emptyContext;
            assertEq(keccak256(abi.encode(v.hookContext())), keccak256(abi.encode(emptyContext)));
            (uint256 p, int24 t, uint64 at) = v.sessionReference();
            assertEq(p, 0);
            assertEq(t, 0);
            assertEq(at, 0);
            for (uint256 n = 1; n < nextNonce[i]; ++n) assertTrue(clearing.nonceUsed(address(v), n));
            assertFalse(clearing.nonceUsed(address(v), nextNonce[i]));
        }
        _conserved(coin0, 1000 ether);
        _conserved(coin1, 2_000_000e6);
    }

    function _conserved(NativeTestToken token, uint256 initialMint) private view {
        assertEq(token.totalSupply(), initialMint);
        assertEq(
            token.balanceOf(address(this)) + token.balanceOf(address(core)) + token.balanceOf(address(vault1))
                + token.balanceOf(address(vault2)) + token.balanceOf(investor1) + token.balanceOf(investor2),
            initialMint
        );
    }
}
