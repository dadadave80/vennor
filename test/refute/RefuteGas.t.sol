// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {GasAcceptance} from "test/helpers/GasAcceptance.sol";
import {FlowHookBase} from "test/FlowHook.t.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook} from "src/VennorHook.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Permit2Deployer} from "hookmate/artifacts/Permit2.sol";
import {V4RouterDeployer} from "hookmate/artifacts/V4Router.sol";
import {IUniswapV4Router04} from "hookmate/interfaces/router/IUniswapV4Router04.sol";

/// @dev Posts an order straight to the hook on the external-oracle fixture: the vault holds the
/// escrowed claims and no claim of the token it buys, so the first fill mints a new slot.
abstract contract ExternalPost is NativeFixture, IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address to, Currency currency, uint256 amount) = abi.decode(data, (address, Currency, uint256));
        core.mint(to, currency.toId(), amount);
        core.sync(currency);
        NativeTestToken(Currency.unwrap(currency)).transfer(address(core), amount);
        core.settle();
        return "";
    }

    /// @dev The limit is the reference price, the limit openFlow sets for these intents.
    function _postDirect(StrategyVault v, bool sell0, uint256 amount) internal {
        Currency c = sell0 ? pool.currency0 : pool.currency1;
        NativeTestToken(Currency.unwrap(c)).mint(address(this), amount);
        core.unlock(abi.encode(address(v), c, amount));
        (uint256 price,,) = refFeed.read();
        vm.startPrank(address(v));
        core.approve(address(liquidityHook), c.toId(), amount);
        liquidityHook.postOrder(sell0, price, uint64(vm.getBlockTimestamp() + 600));
        vm.stopPrank();
    }

    /// @dev down: vault2 rests 1,600 USDC (sells token1) and meets zero-for-one swaps.
    /// up: vault1 rests 1 token0 and meets one-for-zero swaps. Seeded: through openFlow.
    function _restOrder(bool down, bool seeded) internal returns (StrategyVault v, uint256 boughtId) {
        v = down ? vault2 : vault1;
        boughtId = uint160(address(down ? coin0 : coin1));
        if (seeded) {
            PairClearinghouse.Intent memory b =
                down ? intent(false, false, 1600e6, 0.79 ether) : intent(true, true, 1 ether, 1990e6);
            clearing.openFlow(b, signFlow(b, down ? MANAGER_KEY_2 : MANAGER_KEY_1));
            assertEq(core.balanceOf(address(v), boughtId), 1, "openFlow seeded the bought token's claim");
        } else {
            _postDirect(v, !down, down ? 1600e6 : 1 ether);
            assertEq(core.balanceOf(address(v), boughtId), 0, "no claim of the bought token");
        }
        vm.roll(block.number + 1);
    }
}

/// @dev External-oracle pair (the default fixture): the end-liquidity guard does not apply, so a
/// swap larger than the in-range liquidity slides to its price limit through empty bitmap words.
contract RefuteGasExternalOracleTest is ExternalPost, GasAcceptance {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    address internal trader = address(0x7777);
    SwapParams internal sp;
    StrategyVault internal watched;
    uint256 internal watchedId;

    function setUp() public override {
        super.setUp();
        router = new PoolSwapTest(core);
        coin0.mint(trader, 1000 ether);
        coin1.mint(trader, 2_000_000e6);
        vm.startPrank(trader);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        uint256 before = core.balanceOf(address(watched), watchedId);
        vm.prank(trader);
        try router.swap{gas: gasLimit}(pool, sp, PoolSwapTest.TestSettings(false, false), "") {
            ok = true;
        } catch {}
        filled = core.balanceOf(address(watched), watchedId) != before;
    }

    function _orderAndTwin(bool down, bool seeded) internal returns (uint256 order, uint256 twin) {
        (watched, watchedId) = _restOrder(down, seeded);
        order = vm.snapshotState();
        vm.prank(address(watched));
        liquidityHook.clearOrder();
        twin = vm.snapshotState();
    }

    function _row(string memory shape, bool down, bool seeded) internal returns (uint256 twin) {
        uint256 order;
        (order, twin) = _orderAndTwin(down, seeded);
        Acceptance memory a = _acceptance(order, twin, address(liquidityHook));
        _assertAcceptance("PoolSwapTest", shape, seeded ? "openFlow" : "no, posted directly", a);
    }

    /// @dev R1: exact in, more than the pool holds, to the router-style MIN/MAX price limit.
    function _exhaustingRow(bool down, bool seeded) internal {
        sp = down
            ? SwapParams(true, -500 ether, TickMath.MIN_SQRT_PRICE + 1)
            : SwapParams(false, -1_000_000e6, TickMath.MAX_SQRT_PRICE - 1);
        uint256 twin = _row(down ? "R1 exhausting, zero for one" : "R1 exhausting, one for zero", down, seeded);
        vm.revertToState(twin);
        vm.prank(trader);
        router.swap(pool, sp, PoolSwapTest.TestSettings(false, false), "");
        assertEq(core.getLiquidity(pool.toId()), 0, "the twin takes the whole in-range liquidity");
    }

    /// @dev R2: the same zero-for-one swap with its price limit 20 empty bitmap words past the
    /// lowest range edge.
    function _partialSlideRow(bool seeded) internal {
        sp = SwapParams(true, -500 ether, TickMath.getSqrtPriceAtTick(center - 1200 - 20 * 60 * 256));
        _row("R2 limit 20 empty words past liquidity", true, seeded);
    }

    function test_gasAcceptanceExhaustingZeroForOne() public {
        _exhaustingRow(true, false);
    }

    function test_gasAcceptanceExhaustingZeroForOneSeeded() public {
        _exhaustingRow(true, true);
    }

    function test_gasAcceptanceExhaustingOneForZero() public {
        _exhaustingRow(false, false);
    }

    function test_gasAcceptanceExhaustingOneForZeroSeeded() public {
        _exhaustingRow(false, true);
    }

    function test_gasAcceptancePartialSlide() public {
        _partialSlideRow(false);
    }

    function test_gasAcceptancePartialSlideSeeded() public {
        _partialSlideRow(true);
    }
}

/// @dev The same exhausting swap through the real Hookmate V4 router artifact (the design's
/// fallback public router), exact in with the router's own MIN/MAX price limit and a minimum
/// output equal to what the order-free pool pays, in both directions.
contract RefuteGasExternalHookmateTest is ExternalPost, GasAcceptance {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    IUniswapV4Router04 internal hookmate;
    address internal trader = address(0x7777);
    bool internal zeroForOne;
    uint256 internal amountIn;
    uint256 internal minOut;

    function setUp() public override {
        super.setUp();
        hookmate = IUniswapV4Router04(payable(V4RouterDeployer.deploy(address(core), Permit2Deployer.deploy())));
        coin0.mint(trader, 1000 ether);
        coin1.mint(trader, 2_000_000e6);
        vm.startPrank(trader);
        coin0.approve(address(hookmate), type(uint256).max);
        coin1.approve(address(hookmate), type(uint256).max);
        vm.stopPrank();
    }

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        StrategyVault v = zeroForOne ? vault2 : vault1;
        uint256 id = uint160(address(zeroForOne ? coin0 : coin1));
        uint256 before = core.balanceOf(address(v), id);
        uint256 deadline = vm.getBlockTimestamp() + 1;
        vm.prank(trader);
        try hookmate.swapExactTokensForTokens{gas: gasLimit}(amountIn, minOut, zeroForOne, pool, "", trader, deadline) {
            ok = true;
        } catch {}
        filled = core.balanceOf(address(v), id) != before;
    }

    function _orderAndTwin(bool down, bool seeded) internal returns (uint256 order, uint256 twin) {
        zeroForOne = down;
        amountIn = down ? 500 ether : 1_000_000e6;
        (StrategyVault v,) = _restOrder(down, seeded);
        order = vm.snapshotState();
        vm.prank(address(v));
        liquidityHook.clearOrder();
        uint256 deadline = vm.getBlockTimestamp() + 1;
        vm.prank(trader);
        BalanceDelta d = hookmate.swapExactTokensForTokens(amountIn, 0, down, pool, "", trader, deadline);
        uint256 paid = uint256(int256(down ? d.amount1() : d.amount0()));
        vm.revertToState(order);
        minOut = paid;
        order = vm.snapshotState();
        vm.prank(address(v));
        liquidityHook.clearOrder();
        twin = vm.snapshotState();
    }

    function _exhaustingRow(bool down, bool seeded) internal {
        (uint256 order, uint256 twin) = _orderAndTwin(down, seeded);
        Acceptance memory a = _acceptance(order, twin, address(liquidityHook));
        _assertAcceptance(
            "Hookmate V4Router",
            down ? "R1 exhausting, zero for one" : "R1 exhausting, one for zero",
            seeded ? "openFlow" : "no, posted directly",
            a
        );
    }

    function test_gasAcceptanceHookmateExhaustingZeroForOne() public {
        _exhaustingRow(true, false);
    }

    function test_gasAcceptanceHookmateExhaustingZeroForOneSeeded() public {
        _exhaustingRow(true, true);
    }

    function test_gasAcceptanceHookmateExhaustingOneForZero() public {
        _exhaustingRow(false, false);
    }

    function test_gasAcceptanceHookmateExhaustingOneForZeroSeeded() public {
        _exhaustingRow(false, true);
    }
}

/// @dev Hook-referenced pair through PoolSwapTest, the builders' own caller and scenario 1,
/// with the swapper either holding the token it buys or never having held it.
abstract contract RecipientWindow is FlowHookBase, GasAcceptance {
    SwapParams internal sp;
    address internal fresh = address(0xF4E54);

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        (uint256 a0,) = _claims(vault1);
        vm.prank(fresh);
        try router.swap{gas: gasLimit}(pool, sp, PoolSwapTest.TestSettings(false, false), "") {
            ok = true;
        } catch {}
        (uint256 b0,) = _claims(vault1);
        filled = a0 != b0;
    }

    function _setUp(bool freshRecipient) internal returns (uint256 order, uint256 twin) {
        _shiftRanges();
        if (seedFirst) _seedBuySlots(2);
        _next(1);
        _push(center + 1300);
        _next(1);
        _push(center - 1300);
        _next(3000);
        _swapExact(true, -1e9);
        _next(3000);
        _post(vault1, true, 0.2 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        _post(vault2, true, 0.2 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        sp = SwapParams(false, 100 ether, TickMath.getSqrtPriceAtTick(center + 1300));
        coin1.mint(fresh, 1_000_000e6);
        if (!freshRecipient) coin0.mint(fresh, 1);
        vm.prank(fresh);
        coin1.approve(address(router), type(uint256).max);
        order = vm.snapshotState();
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        vm.prank(address(vault2));
        liquidityHook.clearOrder();
        twin = vm.snapshotState();
    }

    /// @dev One row of acceptance tests 1 to 3: scenario 1's state and swap, sent by `fresh`.
    /// `seeded`: both vaults hold a seeded token1 claim left by an earlier flow; openFlow cannot
    /// open in this state (both vaults are over the 85% base bound).
    function _recipientRow(string memory token, bool freshRecipient, bool seeded) internal {
        seedFirst = seeded;
        (uint256 order, uint256 twin) = _setUp(freshRecipient);
        Acceptance memory a = _acceptance(order, twin, address(liquidityHook));
        _assertAcceptance(
            "PoolSwapTest",
            string.concat(token, freshRecipient ? ", fresh recipient" : ", holder"),
            seeded ? "seed from an earlier flow, posted directly" : "no, posted directly",
            a
        );
    }
}

/// @dev The deleted controls' holder and fresh-recipient shapes with the fixture's own tokens.
contract RefuteGasRecipientTest is RecipientWindow {
    function test_gasAcceptanceHolder() public {
        _recipientRow("fixture token", false, false);
    }

    function test_gasAcceptanceHolderSeeded() public {
        _recipientRow("fixture token", false, true);
    }

    function test_gasAcceptanceFreshRecipient() public {
        _recipientRow("fixture token", true, false);
    }

    function test_gasAcceptanceFreshRecipientSeeded() public {
        _recipientRow("fixture token", true, true);
    }
}

/// @dev A token that writes one extra storage slot per recipient on every transfer, as
/// holder-tracking and checkpointing tokens do. Everything else is the fixture's ERC20.
contract HeavyTestToken is NativeTestToken {
    mapping(address => uint256) public received;

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        ++received[to];
    }
}

/// @dev The builders' scenario 1 on the hook-referenced pair with both pair tokens' code replaced
/// by HeavyTestToken (same storage layout plus one mapping). The router's settle and take run
/// after the fill.
contract RefuteGasHeavyTokenTest is RecipientWindow {
    function setUp() public override {
        super.setUp();
        bytes memory heavy = address(new HeavyTestToken()).code;
        vm.etch(address(coin0), heavy);
        vm.etch(address(coin1), heavy);
    }

    function test_gasAcceptanceHeavyTokenHolder() public {
        _recipientRow("heavy token", false, false);
    }

    function test_gasAcceptanceHeavyTokenHolderSeeded() public {
        _recipientRow("heavy token", false, true);
    }

    /// @dev R3's shape: the costlier token and a swapper who has never held token0.
    function test_gasAcceptanceHeavyTokenFreshRecipient() public {
        _recipientRow("heavy token", true, false);
    }

    function test_gasAcceptanceHeavyTokenFreshRecipientSeeded() public {
        _recipientRow("heavy token", true, true);
    }
}

/// @dev Hook-referenced pair through the vendored Hookmate V4 router artifact (the design's
/// fallback public router), deployed against this fixture's PoolManager. Same state as the builders' scenario 1: two orders of 0.2 token0 that
/// each mint the vault's first buy-side claim, and an exact-output swap whose remainder crosses
/// two initialized ticks and a bitmap word, ending inside vault2's range.
contract RefuteGasHookmateTest is FlowHookBase, GasAcceptance {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    IUniswapV4Router04 internal hookmate;
    uint256 internal amountOut;
    address internal receiver;

    function _revertTo(uint256 snap) internal override {
        vm.revertToState(snap);
    }

    function _try(uint256 gasLimit) internal override returns (bool ok, bool filled) {
        (uint256 a0,) = _claims(vault1);
        try hookmate.swapTokensForExactTokens{gas: gasLimit}(
            amountOut, type(uint256).max, false, pool, "", receiver, vm.getBlockTimestamp() + 1
        ) {
            ok = true;
        } catch {}
        (uint256 b0,) = _claims(vault1);
        filled = a0 != b0;
    }

    function _setUp(address to) internal returns (uint256 order, uint256 twin) {
        hookmate = IUniswapV4Router04(payable(V4RouterDeployer.deploy(address(core), Permit2Deployer.deploy())));
        coin1.mint(address(this), 10_000_000e6);
        coin1.approve(address(hookmate), type(uint256).max);
        _shiftRanges();
        if (seedFirst) _seedBuySlots(2);
        _next(1);
        _push(center + 1300);
        _next(1);
        _push(center - 1300);
        _next(3000);
        _swapExact(true, -1e9);
        _next(3000);
        uint256 probe = vm.snapshotState();
        BalanceDelta d = router.swap(
            pool,
            SwapParams(false, 100 ether, TickMath.getSqrtPriceAtTick(center + 1290)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        uint256 available = uint256(int256(d.amount0()));
        vm.revertToState(probe);
        amountOut = available;
        _post(vault1, true, 0.2 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        _post(vault2, true, 0.2 ether, 1, uint64(vm.getBlockTimestamp() + 600));
        receiver = to;
        order = vm.snapshotState();
        vm.prank(address(vault1));
        liquidityHook.clearOrder();
        vm.prank(address(vault2));
        liquidityHook.clearOrder();
        twin = vm.snapshotState();
    }

    /// @dev One row: exact output through Hookmate to `to`. `seeded` as in RecipientWindow.
    function _hookmateRow(address to, bool seeded) internal {
        seedFirst = seeded;
        (uint256 order, uint256 twin) = _setUp(to);
        Acceptance memory a = _acceptance(order, twin, address(liquidityHook));
        _assertAcceptance(
            "Hookmate V4Router",
            to == address(this) ? "scenario 1 exact out, holder" : "scenario 1 exact out, fresh receiver",
            seeded ? "seed from an earlier flow, posted directly" : "no, posted directly",
            a
        );
    }

    function test_gasAcceptanceHookmateHolder() public {
        _hookmateRow(address(this), false);
    }

    function test_gasAcceptanceHookmateHolderSeeded() public {
        _hookmateRow(address(this), true);
    }

    function test_gasAcceptanceHookmateFreshReceiver() public {
        _hookmateRow(address(0xF4E54), false);
    }

    function test_gasAcceptanceHookmateFreshReceiverSeeded() public {
        _hookmateRow(address(0xF4E54), true);
    }
}

/// @dev The fixture's ERC20 plus a fixed amount of extra work on every transfer.
contract CostlyTestToken is NativeTestToken {
    uint256 internal immutable extraGas;

    constructor(uint256 extra) {
        extraGas = extra;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        uint256 start = gasleft();
        while (start - gasleft() < extraGas) {}
    }
}

/// @dev How much post-swap work (token transfer cost, router work after the swap returns) the
/// hook-referenced pair absorbs before a gas limit exists at which the untouched swap succeeds
/// and the order-present swap reverts. Builders' scenario 1, swapper already holds token0.
contract RefuteGasPostSwapThresholdTest is RecipientWindow {
    /// @dev Both pair tokens become CostlyTestToken with 40,000 extra gas per transfer, the
    /// largest value R3's threshold search tried, and the swapper has never held token0.
    function _costlyRow(bool seeded) internal {
        bytes memory costly = address(new CostlyTestToken(40_000)).code;
        vm.etch(address(coin0), costly);
        vm.etch(address(coin1), costly);
        _recipientRow("costly token, 40,000 gas per transfer", true, seeded);
    }

    function test_gasAcceptanceCostlyTokenFreshRecipient() public {
        _costlyRow(false);
    }

    function test_gasAcceptanceCostlyTokenFreshRecipientSeeded() public {
        _costlyRow(true);
    }
}
