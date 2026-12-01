// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {FlowLogs} from "test/FlowLifecycle.t.sol";
import {hookError} from "test/FlowHook.t.sol";
import {consentAndActivate, renewConsent} from "test/helpers/OpenConsent.sol";
import {VennorHook} from "src/VennorHook.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {CrossingMath} from "src/CrossingMath.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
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

    /// @dev The flow the handler expects each vault to have open, measured from the hook's fill events.
    struct GhostFlow {
        bool open;
        bool armed;
        uint256 sold;
        uint256 bought;
    }

    /// @dev One leg of a settlement, with the amounts the clearinghouse is expected to compute.
    struct Settlement {
        PairClearinghouse.Intent intent;
        bytes signature;
        bool flow;
        uint256 flowSell;
        uint256 flowBuy;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 quote;
        uint256 residualBuy;
        uint256 fee;
        Assets before;
        VennorTypes.Position old;
    }

    error ExitProbed();

    uint256 public recentActions;
    uint256[17] public attempts;
    uint256[17] public successes;
    uint256[2] public ghostEpoch;
    uint256[2] public ghostBudget;
    uint256[2] public nextNonce;
    uint256[2][2] private ghostShares;
    VennorTypes.Phase[2] private ghostPhase;
    bool[2] private ghostPaused;
    /// @dev The last second of each curator's consent to open, as the handler gave it.
    uint256[2] private ghostConsent;
    GhostFlow[2] private ghostFlow;
    /// @dev The one-atom claim seeded by vault i's first flow buying token t (0 or 1); it is never redeemed.
    uint256[2][2] private ghostSeed;
    PairClearinghouse.Intent[2] private flowIntent;
    mapping(uint256 nonce => uint256 count)[2] private spends;
    mapping(uint256 nonce => uint256 count)[2] private resumes;
    mapping(uint256 nonce => bool opened)[2] private flowNonce;
    uint256 private entropy;
    PoolSwapTest private router;
    address private stranger = address(0x5555);

    // One byte per call retains the last 32 action IDs and whether each made a transition.
    modifier recordAction(uint256 index) {
        uint256 before = successes[index];
        uint256[2] memory budget = [vault1.remainingBudgetQuote(), vault2.remainingBudgetQuote()];
        ++attempts[index];
        entropy = uint256(keccak256(abi.encode(entropy, msg.data)));
        vm.recordLogs();
        _;
        _logs();
        assertLe(vault1.remainingBudgetQuote(), budget[0], "remainingBudgetQuote never increases");
        assertLe(vault2.remainingBudgetQuote(), budget[1], "remainingBudgetQuote never increases");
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

    function _claimsOf(uint256 i) private view returns (Assets memory c) {
        c.base = core.balanceOf(address(getVault(i)), uint160(address(coin0)));
        c.quote = core.balanceOf(address(getVault(i)), uint160(address(coin1)));
    }

    function _seed(uint256 i, bool token0) private view returns (uint256) {
        return ghostSeed[i][token0 ? 0 : 1];
    }

    function _allowance(uint256 i, bool token0) private view returns (uint256) {
        return core.allowance(address(getVault(i)), address(liquidityHook), uint160(address(token0 ? coin0 : coin1)));
    }

    function _mark(Assets memory a) private pure returns (uint256) {
        return a.base * QUOTE / 1e18 + a.quote;
    }

    function _active(uint256 i) private view returns (bool) {
        return ghostPhase[i] == VennorTypes.Phase.Active;
    }

    /// @dev Mirrors the hook's readiness for the swap that would open trading. A Closed vault is ready, a vault in
    /// Setup once its mandate expired, an Active vault while it is openable: consent live, not paused, mandate not
    /// expired, and the oracle (always QUOTE at currentTick, so coherent) fresh and within maxSpotDeviation of spot.
    function _ready(uint256 i) private view returns (bool) {
        if (ghostPhase[i] == VennorTypes.Phase.Closed) return true;
        if (ghostPhase[i] == VennorTypes.Phase.Setup) return vm.getBlockTimestamp() > policy.expiry;
        (,, uint64 fed) = refFeed.read();
        (, int24 spot,,) = IPoolManager(address(core)).getSlot0(pool.toId());
        int256 gap = int256(spot) - int256(currentTick);
        return vm.getBlockTimestamp() <= ghostConsent[i] && !ghostPaused[i] && vm.getBlockTimestamp() <= policy.expiry
            && vm.getBlockTimestamp() - fed <= policy.oracleMaxAge && (gap < 0 ? -gap : gap) <= policy.maxSpotDeviation;
    }

    function _tradingOpen() private view returns (bool open) {
        (,,, open) = liquidityHook.mark();
    }

    /// @dev Whether a swap passes the trading gate: trading latched open, or both vaults ready to open it.
    function _canSwap() private view returns (bool) {
        return _tradingOpen() || (_ready(0) && _ready(1));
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

    /// @dev The vault picked by the seed if its flow is open, else the other one if its flow is open, else 2.
    function _flowVault(uint256 seed) private view returns (uint256 i) {
        i = seed & 1;
        if (!ghostFlow[i].open) i = 1 - i;
        if (!ghostFlow[i].open) i = 2;
    }

    /// @dev A settlement after one more rebalance interval still falls inside the flow intent's window.
    function _live(uint256 i) private view returns (bool) {
        return vm.getBlockTimestamp() + policy.minRebalanceInterval + 1 <= flowIntent[i].deadline;
    }

    /// @dev The order limit the vault posts: the signed limit or the reference, whichever is better for the vault.
    function _limit(PairClearinghouse.Intent memory a) private pure returns (uint256) {
        uint256 signed = a.sellToken0
            ? FullMath.mulDivRoundingUp(a.minBuyAmount, 1e18, a.sellAmount)
            : a.minBuyAmount == 0 ? type(uint256).max : FullMath.mulDiv(a.sellAmount, 1e18, a.minBuyAmount);
        return a.sellToken0 == (signed > QUOTE) ? signed : QUOTE;
    }

    function activate(uint256 seed) external recordAction(0) {
        uint256 i = seed & 1;
        if (ghostPhase[i] != VennorTypes.Phase.Setup) return;
        _activate(i);
        ++successes[0];
    }

    function _activate(uint256 i) private {
        _advance();
        consentAndActivate(vm, getVault(i));
        ghostConsent[i] = vm.getBlockTimestamp() + 1 hours;
        ++ghostEpoch[i];
        ghostPhase[i] = VennorTypes.Phase.Active;
    }

    /// @dev No order can rest before the first swap. If trading is not yet open, a peer still in an unexpired
    /// Setup is activated, the oracle refreshed, each Active vault's curator consents again, and the first swap is
    /// made: 1 wei of token0 in, which the pool fee takes whole.
    function _ensureTradingOpen(uint256 i) private {
        if (_tradingOpen()) return;
        if (ghostPhase[1 - i] == VennorTypes.Phase.Setup && vm.getBlockTimestamp() <= policy.expiry) _activate(1 - i);
        _advance();
        for (uint256 j; j < 2; ++j) {
            if (!_active(j)) continue;
            renewConsent(vm, getVault(j));
            ghostConsent[j] = vm.getBlockTimestamp() + 1 hours;
        }
        assertTrue(_ready(0) && _ready(1), "both vaults ready for the first swap");
        _swapChecked(true, -1, TickMath.MIN_SQRT_PRICE + 1);
        assertTrue(_tradingOpen());
    }

    /// @dev A public swap. Where the mirror says the gate is shut, the swap must revert PoolNotOpen and nothing else.
    function swap(uint256 seed) external recordAction(1) {
        if (!_active(0) && !_active(1)) return;
        Assets[2] memory beforeAssets = [_assets(0), _assets(1)];
        bool sell0 = seed & 1 == 0;
        uint256 totalBase = (_active(0) ? beforeAssets[0].base : 0) + (_active(1) ? beforeAssets[1].base : 0);
        uint256 amount = totalBase / (10_000 + (seed >> 1) % 10_000);
        if (!sell0) amount = amount * QUOTE / 1e18;
        if (amount == 0) return;
        uint160 limit = sell0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        if (!_canSwap()) {
            vm.expectRevert(hookError(address(liquidityHook), IHooks.beforeSwap.selector, VennorHook.PoolNotOpen.selector));
            router.swap(pool, SwapParams(sell0, -int256(amount), limit), PoolSwapTest.TestSettings(false, false), "");
            return;
        }
        _swapChecked(sell0, -int256(amount), limit);
        ++successes[1];
    }

    /// @dev Swaps from the handler's wallet and accounts for every atom. Without a price limit the specified
    /// amount is fully consumed; each vault's claims move by exactly its fill events, and the curve's share of
    /// the swap reaches the two positions pro rata to their liquidity. A fill happens only on an armed flow
    /// before its deadline and at or better than the order's limit.
    function _swapChecked(bool zeroForOne, int256 amountSpecified, uint160 priceLimit)
        private
        returns (uint256[2] memory sold, uint256[2] memory bought)
    {
        uint256[2] memory liquidity = [uint256(vault1.position().liquidity), uint256(vault2.position().liquidity)];
        Assets[2] memory beforeAssets = [_assets(0), _assets(1)];
        uint256[2] memory limit;
        uint64[2] memory deadline;
        for (uint256 i; i < 2; ++i) {
            (,, deadline[i], limit[i]) = liquidityHook.orders(i);
        }
        BalanceDelta delta = router.swap(
            pool,
            SwapParams(zeroForOne, amountSpecified, priceLimit),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        if (priceLimit == TickMath.MIN_SQRT_PRICE + 1 || priceLimit == TickMath.MAX_SQRT_PRICE - 1) {
            assertEq(zeroForOne == (amountSpecified < 0) ? delta.amount0() : delta.amount1(), amountSpecified);
        }
        Vm.Log[] memory logs = _logs();
        int256[2][2] memory claimed;
        int256[2] memory curve = [-int256(delta.amount0()), -int256(delta.amount1())];
        for (uint256 i; i < 2; ++i) {
            (sold[i], bought[i]) = FlowLogs.orderFills(logs, address(liquidityHook), address(getVault(i)));
            claimed[i][0] = zeroForOne ? int256(bought[i]) : -int256(sold[i]);
            claimed[i][1] = zeroForOne ? -int256(sold[i]) : int256(bought[i]);
            curve[0] -= claimed[i][0];
            curve[1] -= claimed[i][1];
            if (sold[i] == 0 && bought[i] == 0) continue;
            assertTrue(ghostFlow[i].open && ghostFlow[i].armed, "only an armed open flow fills");
            assertLe(vm.getBlockTimestamp(), deadline[i], "no fill after the order deadline");
            if (zeroForOne) assertGe(FullMath.mulDiv(bought[i], limit[i], 1e18), sold[i], "fill at or above limit");
            else assertGe(bought[i], FullMath.mulDivRoundingUp(sold[i], limit[i], 1e18), "fill at or above limit");
            ghostFlow[i].sold += sold[i];
            ghostFlow[i].bought += bought[i];
        }
        // No initialized tick is crossed by these small swaps. Principal and LP fees accrue pro rata to active liquidity.
        int256 total = int256(liquidity[0] + liquidity[1]);
        for (uint256 i; i < 2; ++i) {
            Assets memory afterAssets = _assets(i);
            int256 share = int256(liquidity[i]);
            assertApproxEqAbs(
                int256(afterAssets.base) - int256(beforeAssets[i].base), claimed[i][0] + curve[0] * share / total, 5
            );
            assertApproxEqAbs(
                int256(afterAssets.quote) - int256(beforeAssets[i].quote), claimed[i][1] + curve[1] * share / total, 5
            );
        }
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
        _settled(i, a, a.sellAmount, a.minBuyAmount, fee, fee, beforeAssets, oldPosition);
        ++nextNonce[i];
    }

    /// @dev The vault parted with `sold` and received `bought` less the explicit fee; the budget is charged
    /// the larger of the clearinghouse's cost and the measured value loss, as finishSession does.
    function _settled(
        uint256 i,
        PairClearinghouse.Intent memory a,
        uint256 sold,
        uint256 bought,
        uint256 fee,
        uint256 cost,
        Assets memory beforeAssets,
        VennorTypes.Position memory oldPosition
    ) private {
        Assets memory result = _assets(i);
        uint256 expectedBase = a.sellToken0 ? beforeAssets.base - sold : beforeAssets.base + bought;
        uint256 expectedQuote = (a.sellToken0 ? beforeAssets.quote + bought : beforeAssets.quote - sold) - fee;
        // One remove/add rounds token entitlement down. No rounding bound is shared across vaults.
        assertApproxEqAbs(result.base, expectedBase, 2);
        assertApproxEqAbs(result.quote, expectedQuote, 2);
        uint256 beforeValue = _mark(beforeAssets);
        uint256 afterValue = _mark(result);
        uint256 loss = beforeValue > afterValue ? beforeValue - afterValue : 0;
        ghostBudget[i] -= loss > cost ? loss : cost;
        ++ghostEpoch[i];
        if (oldPosition.lower != a.lower) assertEq(_native(i, oldPosition), 0);
        assertEq(getVault(i).position().lower, a.lower);
        assertEq(getVault(i).position().upper, a.upper);
    }

    function paired(uint256 seed) external recordAction(2) {
        if (!_active(0) || !_active(1) || ghostFlow[0].open || ghostFlow[1].open) return;
        if (ghostPaused[0] || ghostPaused[1]) return;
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
        if (!_active(i) || ghostBudget[i] < 15 || ghostFlow[i].open || ghostPaused[i]) return;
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

    /// @dev Every route rejects a spent nonce: a fresh settlement, a flow open, and a closed flow's own intent
    /// presented for settlement while it is still inside its window.
    function replay(uint256 seed) external recordAction(7) {
        uint256 i = seed & 1;
        if (nextNonce[i] == 1) return;
        PairClearinghouse.Intent memory a = _intent(i, true, 1, seed);
        a.nonce = 1 + (seed >> 1) % (nextNonce[i] - 1);
        uint256 route = (seed >> 9) % 3;
        bool open = ghostFlow[i].open;
        if (
            route == 2 && !open && flowIntent[i].vault != address(0)
                && vm.getBlockTimestamp() <= flowIntent[i].deadline
        ) {
            a = flowIntent[i];
            bytes memory sig = sign(a, _key(i));
            vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
            clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(a.minBuyAmount, 0));
        } else if (route == 0 && !open) {
            bytes memory sig = sign(a, _key(i));
            vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
            clearing.executeSingle(a, sig, PairClearinghouse.SingleFillPlan(a.minBuyAmount, 0));
        } else {
            bytes memory sig = signFlow(a, _key(i));
            vm.expectRevert(PairClearinghouse.NonceAlreadyUsed.selector);
            clearing.openFlow(a, sig);
        }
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

    /// @dev Opens a flow from a freshly signed FlowIntent at the reference price. The sell leg moves into claims
    /// and the rest of the position is re-added in the same range; nothing else about the vault changes.
    function openFlow(uint256 seed) external recordAction(10) {
        uint256 i = seed & 1;
        if (!_active(i) || ghostFlow[i].open || ghostPaused[i]) return;
        _ensureTradingOpen(i);
        _advance();
        StrategyVault v = getVault(i);
        Assets memory beforeAssets = _assets(i);
        PairClearinghouse.Intent memory a =
            _intent(i, (seed >> 1) & 1 == 0, _mark(beforeAssets) / (200 + (seed >> 2) % 800), seed);
        a.validAfter = uint64(vm.getBlockTimestamp());
        a.deadline = uint64(vm.getBlockTimestamp() + 600 + (seed >> 12) % 3000);
        VennorTypes.Position memory old = v.position();
        uint256 lastRebalanceAt = v.lastRebalanceAt();
        // The first flow buying a token seeds one claim of it, paid from the wallet once the position is
        // out, so whenever the vault holds any of that token.
        bool buy0 = !a.sellToken0;
        uint256 seeded = _seed(i, buy0) == 0 && (buy0 ? beforeAssets.base : beforeAssets.quote) != 0 ? 1 : 0;
        bytes32 id = clearing.openFlow(a, signFlow(a, _key(i)));
        ghostSeed[i][buy0 ? 0 : 1] += seeded;
        assertEq(id, clearing.hashFlowIntent(a));
        ++nextNonce[i];
        flowIntent[i] = a;
        ghostFlow[i] = GhostFlow({open: true, armed: true, sold: 0, bought: 0});
        Assets memory afterAssets = _assets(i);
        // The position is removed and re-added once, at the same price; the claims count in totalAssets,
        // the seed does not.
        assertApproxEqAbs(afterAssets.base + (buy0 ? seeded : 0), beforeAssets.base, 2);
        assertApproxEqAbs(afterAssets.quote + (buy0 ? 0 : seeded), beforeAssets.quote, 2);
        assertEq(v.position().lower, old.lower);
        assertEq(v.position().upper, old.upper);
        assertEq(_native(i, v.position()), v.position().liquidity);
        assertEq(v.lastRebalanceAt(), lastRebalanceAt);
        (bool active,,,) = liquidityHook.orders(i);
        assertTrue(active, "openFlow posts the order");
        ++successes[10];
    }

    /// @dev A public swap in a new block, so the hook's mark is fresh, on the side that fills the picked vault's
    /// order. One call in four instead pushes the spot 31 to 60 ticks past the reference against that order and,
    /// once the mark has caught up, swaps back to where it started: the way back is a fill attempt the order's
    /// limit must refuse. Either price-limited swap can fill the other side. Completes when some order filled.
    function flowSwap(uint256 seed) external recordAction(11) {
        uint256 i = _flowVault(seed);
        if (i == 2 || !_canSwap()) return;
        PairClearinghouse.Intent memory a = flowIntent[i];
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 1 + (seed >> 1) % 30);
        uint256[2] memory sold;
        if ((seed >> 14) % 4 == 3) {
            int24 ticks = int24(int256(31 + (seed >> 16) % 30));
            uint160 target = TickMath.getSqrtPriceAtTick(a.sellToken0 ? currentTick - ticks : currentTick + ticks);
            (uint160 start,,,) = IPoolManager(address(core)).getSlot0(pool.toId());
            if (a.sellToken0 ? target >= start : target <= start) return;
            (sold,) = _swapChecked(a.sellToken0, a.sellToken0 ? -int256(5 ether) : -int256(10_000e6), target);
            (uint160 pushed,,,) = IPoolManager(address(core)).getSlot0(pool.toId());
            if (pushed != start) {
                // The mark moves at most a tick a second.
                vm.roll(vm.getBlockNumber() + 1);
                vm.warp(vm.getBlockTimestamp() + 121);
                (uint256[2] memory back,) =
                    _swapChecked(!a.sellToken0, a.sellToken0 ? -int256(10_000e6) : -int256(5 ether), start);
                sold[0] += back[0];
                sold[1] += back[1];
            }
        } else {
            uint256 out = (a.sellAmount - ghostFlow[i].sold) * (25 + (seed >> 6) % 101) / 100;
            if (out == 0) return;
            int256 amount = int256(out);
            if ((seed >> 13) & 1 == 0) {
                amount = -int256(a.sellToken0 ? out * QUOTE / 1e18 + 1 : out * 1e18 / QUOTE + 1);
            }
            (sold,) = _swapChecked(
                !a.sellToken0, amount, a.sellToken0 ? TickMath.MAX_SQRT_PRICE - 1 : TickMath.MIN_SQRT_PRICE + 1
            );
        }
        if (sold[0] + sold[1] != 0) ++successes[11];
    }

    /// @dev Builds the resume leg for vault i's open flow, from the handler's measured fills.
    function _flowLeg(uint256 i) private view returns (Settlement memory s) {
        s.intent = flowIntent[i];
        s.signature = sign(s.intent, _key(i));
        s.flow = true;
        s.flowSell = ghostFlow[i].sold;
        s.flowBuy = ghostFlow[i].bought;
        s.before = _assets(i);
        s.old = getVault(i).position();
    }

    /// @dev Sets the solver's quote for the leg's whole unmatched part and the residual the clearinghouse is
    /// expected to make of it. The residual wanted is the smallest output the clearinghouse accepts, and never
    /// less than the residual's value at the reference. With no flow sold the quote is that residual; otherwise
    /// it is the whole unmatched part at the same rate, and the clearinghouse scales it to what flow left (a fully
    /// sold leg then carries a non-zero quote and pays nothing). False when the leg has nothing left to sell yet
    /// would still fall short of a minimum.
    function _residual(Settlement memory s) private pure returns (bool) {
        PairClearinghouse.Intent memory a = s.intent;
        uint256 unmatched = a.sellAmount - s.matchedSell;
        uint256 rest = unmatched - s.flowSell;
        uint256 have = s.flowBuy + s.matchedBuy;
        uint256 need = a.minBuyAmount > have ? a.minBuyAmount - have : 0;
        if (s.flowSell != 0 || s.flowBuy != 0) {
            uint256 share = FullMath.mulDivRoundingUp(a.minBuyAmount, a.sellAmount - s.flowSell, a.sellAmount);
            if (share > s.matchedBuy && share - s.matchedBuy > need) need = share - s.matchedBuy;
        }
        if (rest == 0) {
            s.quote = s.flowSell == 0 ? 0 : _fair(a.sellToken0, unmatched);
            s.residualBuy = 0;
            return need == 0;
        }
        uint256 fair = _fair(a.sellToken0, rest);
        uint256 want = need > fair ? need : fair;
        if (s.flowSell == 0) {
            (s.quote, s.residualBuy) = (want, want);
        } else {
            s.quote = FullMath.mulDivRoundingUp(want, unmatched, rest);
            s.residualBuy = FullMath.mulDivRoundingUp(s.quote, rest, unmatched);
        }
        return true;
    }

    function _fair(bool sell0, uint256 amount) private pure returns (uint256) {
        return sell0 ? CrossingMath.valueCeil(amount, QUOTE) : FullMath.mulDivRoundingUp(amount, 1e18, QUOTE);
    }

    function _legCost(bool sell0, uint256 sold, uint256 bought) private pure returns (uint256) {
        uint256 valueSold = sell0 ? CrossingMath.valueCeil(sold, QUOTE) : sold;
        uint256 valueBought = sell0 ? bought : CrossingMath.valueFloor(bought, QUOTE);
        return valueSold > valueBought ? valueSold - valueBought : 0;
    }

    /// @dev Checks one settled leg against its events and the vault, then retires the flow or the nonce.
    function _checkSettlement(uint256 i, Settlement memory s, Vm.Log[] memory logs) private {
        address v = address(getVault(i));
        PairClearinghouse.Intent memory a = s.intent;
        uint256 residualSell = a.sellAmount - s.flowSell - s.matchedSell;
        FlowLogs.Leg memory e = FlowLogs.vaultSettled(logs, address(clearing), v);
        assertTrue(e.found);
        assertEq(e.sold, a.sellAmount - s.flowSell, "VaultSettled.sold excludes what flow sold");
        assertEq(e.matchedSell, s.matchedSell);
        assertEq(e.matchedBuy, s.matchedBuy);
        assertEq(e.residualSell, residualSell);
        assertEq(e.residualBuy, s.residualBuy);
        (uint256 count, uint256 flowSell, uint256 flowBuy) = FlowLogs.flowSettled(logs, address(clearing), v);
        assertEq(count, s.flow ? 1 : 0, "FlowSettled exactly for a resumed flow");
        assertEq(flowSell, s.flowSell, "the vault measures what flow sold");
        assertEq(flowBuy, s.flowBuy, "the vault measures what flow bought");
        uint256 cost = _legCost(a.sellToken0, s.matchedSell, s.matchedBuy)
            + _legCost(a.sellToken0, residualSell, s.residualBuy) + s.fee;
        _settled(i, a, a.sellAmount - s.flowSell, s.matchedBuy + s.residualBuy, s.fee, cost, s.before, s.old);
        if (s.flow) delete ghostFlow[i];
        else ++nextNonce[i];
    }

    /// @dev Settles an open flow alone, by its stored intent and the curator's Intent signature over it.
    function settleFlowSingle(uint256 seed) external recordAction(12) {
        uint256 i = _flowVault(seed);
        if (i == 2 || ghostPaused[i] || ghostBudget[i] < 15 || !_live(i)) return;
        _advance();
        Settlement memory s = _flowLeg(i);
        s.fee = 1 + (seed >> 8) % 5;
        assertTrue(_residual(s), "a flow leg alone can always settle");
        clearing.executeSingle(s.intent, s.signature, PairClearinghouse.SingleFillPlan(s.quote, s.fee));
        _checkSettlement(i, s, _logs());
        ++successes[12];
    }

    /// @dev Crosses what is left of the legs at the reference, exactly as the clearinghouse does.
    function _match(Settlement[2] memory s, bool cross) private pure returns (bool) {
        (s[0].matchedSell, s[0].matchedBuy, s[1].matchedSell, s[1].matchedBuy) = (0, 0, 0, 0);
        if (cross) {
            uint256 leftA = s[0].intent.sellAmount - s[0].flowSell;
            uint256 leftB = s[1].intent.sellAmount - s[1].flowSell;
            bool a0 = s[0].intent.sellToken0;
            (uint256 m0, uint256 m1) = CrossingMath.cross(a0 ? leftA : leftB, a0 ? leftB : leftA, QUOTE);
            (s[0].matchedSell, s[0].matchedBuy) = a0 ? (m0, m1) : (m1, m0);
            (s[1].matchedSell, s[1].matchedBuy) = (s[0].matchedBuy, s[0].matchedSell);
        }
        bool okA = _residual(s[0]);
        bool okB = _residual(s[1]);
        return okA && okB;
    }

    /// @dev Pair settlement with at least one open flow: a flow leg resumes by its stored intent and its Intent signature,
    /// a leg without a flow is freshly signed and spends its nonce.
    function settleFlowPair(uint256 seed) external recordAction(13) {
        if (!_active(0) || !_active(1) || ghostPaused[0] || ghostPaused[1]) return;
        if ((!ghostFlow[0].open && !ghostFlow[1].open) || ghostBudget[0] < 15 || ghostBudget[1] < 15) return;
        for (uint256 i; i < 2; ++i) {
            if (ghostFlow[i].open && !_live(i)) return;
        }
        _advance();
        Settlement[2] memory s;
        uint256 size = _assets(0).quote < _assets(1).quote ? _assets(0).quote : _assets(1).quote;
        size /= 10_000 + (seed >> 4) % 10_000;
        for (uint256 i; i < 2; ++i) {
            if (ghostFlow[i].open) {
                s[i] = _flowLeg(i);
            } else {
                if (size == 0) return;
                s[i].intent = _intent(i, (seed >> (1 + i)) & 1 == 0, size, seed >> i);
                s[i].signature = sign(s[i].intent, _key(i));
                s[i].before = _assets(i);
                s[i].old = getVault(i).position();
            }
            s[i].fee = (seed >> (8 + 4 * i)) % 5;
        }
        bool cross = s[0].intent.sellToken0 != s[1].intent.sellToken0 && (seed >> 3) & 1 == 0;
        if (!_match(s, cross)) {
            cross = false;
            assertTrue(_match(s, false), "uncrossed legs can always settle");
        }
        clearing.execute(
            s[0].intent,
            s[1].intent,
            s[0].signature,
            s[1].signature,
            PairClearinghouse.FillPlan(cross, s[0].quote, s[1].quote, s[0].fee, s[1].fee)
        );
        Vm.Log[] memory logs = _logs();
        _checkSettlement(0, s[0], logs);
        _checkSettlement(1, s[1], logs);
        ++successes[13];
    }

    /// @dev The curator closes at any time; a stranger is refused until the deadline has passed, then succeeds.
    /// Closing moves claims into the wallet one for one and changes nothing else but the epoch, which moves
    /// only if flow sold something.
    function closeFlow(uint256 seed) external recordAction(14) {
        uint256 i = _flowVault(seed);
        if (i == 2) return;
        StrategyVault v = getVault(i);
        address caller = curatorAddress(i == 0);
        if ((seed >> 1) & 1 == 1) {
            caller = stranger;
            (,, uint64 deadline,,,) = v.flow();
            if (vm.getBlockTimestamp() <= deadline) {
                vm.prank(stranger);
                vm.expectRevert(StrategyVault.Unauthorized.selector);
                v.closeFlow();
                vm.warp(uint256(deadline) + 1);
            }
        }
        Assets memory beforeAssets = _assets(i);
        VennorTypes.Position memory pos = v.position();
        uint256 lastRebalanceAt = v.lastRebalanceAt();
        vm.prank(caller);
        v.closeFlow();
        (bytes32 id, uint256 sold, uint256 bought, uint256 loss) = FlowLogs.flowClosed(_logs(), address(v));
        assertEq(id, clearing.hashFlowIntent(flowIntent[i]));
        assertEq(sold, ghostFlow[i].sold, "FlowClosed.sold is what the hook filled");
        assertEq(bought, ghostFlow[i].bought, "FlowClosed.bought is what the hook paid");
        assertEq(loss, 0, "fills at or above the limit lose nothing at the reference");
        assertEq(keccak256(abi.encode(_assets(i))), keccak256(abi.encode(beforeAssets)));
        assertEq(keccak256(abi.encode(v.position())), keccak256(abi.encode(pos)));
        assertEq(v.lastRebalanceAt(), lastRebalanceAt);
        if (sold != 0) ++ghostEpoch[i];
        delete ghostFlow[i];
        ++successes[14];
    }

    function exitWithFlow(uint256 seed) external recordAction(15) {
        uint256 i = _flowVault(seed);
        if (i == 2) return;
        uint256 j = ghostShares[i][0] > ghostShares[i][1] ? 0 : 1;
        _exit(i, j, ghostShares[i][j] / (1 + (seed >> 1) % 8));
        ++successes[15];
    }

    /// @dev Pauses a vault with an open flow, or unpauses a paused vault. Pausing withdraws the hook's
    /// allowance and unpausing does not restore it.
    function pause(uint256 seed) external recordAction(16) {
        uint256 i = seed & 1;
        bool paused = ghostPaused[i];
        if (!paused && !ghostFlow[i].open) return;
        vm.prank(curatorAddress(i == 0));
        getVault(i).setManagementPaused(!paused);
        ghostPaused[i] = !paused;
        if (!paused) ghostFlow[i].armed = false;
        ++successes[16];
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
        // Entitlement less principal is the idle wallet plus its uncollected fees, and any open flow's claims.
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
            ghostPhase[i] = VennorTypes.Phase.Closed;
        }
        ghostShares[i][j] -= shares;
        ghostBudget[i] = ghostBudget[i] * (supply - shares) / supply;
        ++ghostEpoch[i];
        delete ghostFlow[i];
    }

    /// @dev After any action, one holder of each live vault can still exit a random share of at least a
    /// sixteenth of their balance, with the exact pro rata payout, leaving every invariant intact. The exit
    /// runs in a call that always reverts, so no state is kept.
    function probeExits() external {
        for (uint256 i; i < 2; ++i) {
            if (ghostPhase[i] == VennorTypes.Phase.Closed) continue;
            uint256 j = (entropy >> (8 * i)) & 1;
            if (ghostShares[i][j] == 0) j = 1 - j;
            uint256 shares = ghostShares[i][j] / (1 + (entropy >> (16 + 8 * i)) % 16);
            try this.probeExit(i, j, shares) {}
            catch (bytes memory reason) {
                if (bytes4(reason) != ExitProbed.selector) {
                    assembly ("memory-safe") {
                        revert(add(reason, 32), mload(reason))
                    }
                }
            }
        }
    }

    function probeExit(uint256 i, uint256 j, uint256 shares) external {
        _exit(i, j, shares);
        this.assertState();
        revert ExitProbed();
    }

    /// @dev Counts every nonce spend by route from the clearinghouse's events: a flow open, a cancel, and a
    /// settlement that did not resume a flow each spend one; a resumed flow spends none.
    function _logs() private returns (Vm.Log[] memory logs) {
        logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            Vm.Log memory e = logs[k];
            if (e.emitter != address(clearing)) continue;
            bytes32 topic = e.topics[0];
            if (topic == PairClearinghouse.NonceCancelled.selector) {
                _spend(_index(e.topics[1]), uint256(e.topics[2]));
            } else if (topic == PairClearinghouse.FlowOpened.selector) {
                uint256 i = _index(e.topics[2]);
                (uint256 nonce,) = abi.decode(e.data, (uint256, uint256));
                _spend(i, nonce);
                flowNonce[i][nonce] = true;
            } else if (topic == PairClearinghouse.VaultSettled.selector) {
                uint256 i = _index(e.topics[2]);
                uint256 nonce = abi.decode(e.data, (uint256));
                (uint256 resumed,,) = FlowLogs.flowSettled(logs, address(clearing), address(getVault(i)));
                if (resumed == 0) {
                    _spend(i, nonce);
                } else {
                    assertTrue(flowNonce[i][nonce], "only an opened flow resumes");
                    assertEq(++resumes[i][nonce], 1, "a flow resumes at most once");
                }
            }
        }
    }

    function _index(bytes32 topic) private view returns (uint256) {
        return address(uint160(uint256(topic))) == address(vault1) ? 0 : 1;
    }

    function _spend(uint256 i, uint256 nonce) private {
        assertEq(++spends[i][nonce], 1, "a nonce is spent at most once across all routes");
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
            assertEq(v.managementPaused(), ghostPaused[i]);
            VennorTypes.Position memory pos = v.position();
            assertEq(_native(i, pos), pos.liquidity);
            assertEq(pos.liquidity > 0, _active(i));
            VennorTypes.HookContext memory emptyContext;
            assertEq(keccak256(abi.encode(v.hookContext())), keccak256(abi.encode(emptyContext)));
            (uint256 p, int24 t, uint64 at) = v.sessionReference();
            assertEq(p, 0);
            assertEq(t, 0);
            assertEq(at, 0);
            for (uint256 n = 1; n < nextNonce[i]; ++n) {
                assertTrue(clearing.nonceUsed(address(v), n));
                assertEq(spends[i][n], 1, "every issued nonce was spent by exactly one route");
            }
            assertFalse(clearing.nonceUsed(address(v), nextNonce[i]));
            assertEq(spends[i][nextNonce[i]], 0);
            _flowState(i);
        }
        _holdsNothing(address(liquidityHook));
        _holdsNothing(address(clearing));
        _holdsNothing(address(router));
        _conserved(coin0, 1000 ether);
        _conserved(coin1, 2_000_000e6);
        _backed(coin0, true);
        _backed(coin1, false);
    }

    /// @dev Claims beyond the seeds and the hook's allowance exist only while the flow is open; the order, when
    /// active, belongs to the open flow; the sell-side allowance equals the unsold claims until a pause
    /// withdraws it.
    function _flowState(uint256 i) private view {
        (bool open, bool sell0, uint64 deadline, uint256 sellStart, uint256 priceWad, bytes32 id) = getVault(i).flow();
        GhostFlow memory g = ghostFlow[i];
        Assets memory c = _claimsOf(i);
        (bool active, bool orderSell0, uint64 orderDeadline, uint256 limit) = liquidityHook.orders(i);
        assertEq(open, g.open, "flow open state");
        if (!open) {
            assertEq(c.base, _seed(i, true), "only the seed is held while no flow is open");
            assertEq(c.quote, _seed(i, false), "only the seed is held while no flow is open");
            assertEq(_allowance(i, true), 0);
            assertEq(_allowance(i, false), 0);
            assertFalse(active, "an order is active only while its vault's flow is open");
            return;
        }
        PairClearinghouse.Intent memory a = flowIntent[i];
        assertEq(id, clearing.hashFlowIntent(a));
        assertEq(sell0, a.sellToken0);
        assertEq(sellStart, a.sellAmount);
        assertEq(priceWad, QUOTE);
        assertEq(deadline, a.deadline < policy.expiry ? a.deadline : policy.expiry);
        (uint256 sellClaims, uint256 buyClaims) = sell0 ? (c.base, c.quote) : (c.quote, c.base);
        assertEq(sellClaims, a.sellAmount - g.sold + _seed(i, sell0), "unsold claims, above any seed");
        assertEq(buyClaims, g.bought + _seed(i, !sell0), "bought claims, above the seed");
        uint256 allowance = _allowance(i, sell0);
        assertLe(allowance, a.sellAmount - g.sold, "the hook's allowance never exceeds the unsold claims");
        assertEq(allowance, g.armed ? a.sellAmount - g.sold : 0);
        assertEq(_allowance(i, !sell0), 0);
        if (active) {
            assertEq(orderSell0, sell0);
            assertEq(orderDeadline, deadline);
            assertEq(limit, _limit(a));
        }
    }

    function _holdsNothing(address who) private view {
        assertEq(coin0.balanceOf(who), 0, "holds no token0");
        assertEq(coin1.balanceOf(who), 0, "holds no token1");
        assertEq(core.balanceOf(who, uint160(address(coin0))), 0, "holds no token0 claims");
        assertEq(core.balanceOf(who, uint160(address(coin1))), 0, "holds no token1 claims");
    }

    function _conserved(NativeTestToken token, uint256 initialMint) private view {
        assertEq(token.totalSupply(), initialMint);
        assertEq(
            token.balanceOf(address(this)) + token.balanceOf(address(core)) + token.balanceOf(address(vault1))
                + token.balanceOf(address(vault2)) + token.balanceOf(investor1) + token.balanceOf(investor2)
                + token.balanceOf(address(liquidityHook)) + token.balanceOf(address(clearing))
                + token.balanceOf(address(router)) + token.balanceOf(stranger),
            initialMint
        );
    }

    /// @dev The PoolManager's token balance covers both positions' principal and fees and every claim, and
    /// exceeds them only by rounding dust: at most 8 atoms per handler call (measured: under one).
    function _backed(NativeTestToken token, bool zero) private view {
        uint256 owed;
        for (uint256 i; i < 2; ++i) {
            StrategyVault v = getVault(i);
            Assets memory a = _assets(i);
            Assets memory c = _claimsOf(i);
            (bool open,,,,,) = v.flow();
            // totalAssets counts an open flow's claims but never a seed, which stays a claim on the PoolManager.
            owed += (zero ? a.base : a.quote) - token.balanceOf(address(v)) + (open ? _seed(i, zero) : (zero ? c.base : c.quote));
        }
        uint256 calls;
        for (uint256 k; k < attempts.length; ++k) calls += attempts[k];
        uint256 held = token.balanceOf(address(core));
        assertGe(held, owed, "the PoolManager backs every position and claim");
        assertLe(held, owed + 8 * calls, "the PoolManager keeps only rounding dust beyond what it owes");
    }
}
