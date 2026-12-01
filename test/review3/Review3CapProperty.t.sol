// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {NativeFixture, NativeTestToken} from "test/helpers/NativeFixture.sol";
import {consentAndActivate} from "test/helpers/OpenConsent.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

/// @dev Item 5, the property of Amendment 3.1 on a hook-referenced pair at the factory's cap
/// (maxSpotDeviation = fee / 100 - 1), written independently of the builders' fuzz.
///
/// In one block: the first swap pushes spot from the honest price X (anywhere inside the reference
/// tick r) to the furthest spot the vault admits (just under tick r + c + 1 up, or tick r - c down),
/// vault1 settles an intent at the hook's reference and installs its new range there, and the
/// pusher returns spot to exactly X. The control runs the same intent and plan with no push.
/// The push's effect on vault1, valued at X, is (with push) - (without push); it must not be
/// negative beyond a few atoms of rounding.
///
/// Varied: fee and tick spacing (one contract each), X within its tick, push direction, the new
/// range (an edge strictly between X and the pushed spot when the spacing allows, straddling, or
/// one-sided), its width, the size and side of the sale, vault1's old position in range or out of
/// range on the far side of the push, and vault2 present or exited (Closed).
abstract contract Review3CapBase is NativeFixture {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolSwapTest internal router;
    uint256 internal nonce = 1;
    int24 internal cap;

    struct Case {
        uint160 x;
        int24 r;
        bool up;
        bool sell0;
        uint256 sell;
        int24 lower;
        int24 upper;
        bool oldOut;
        bool peerClosed;
        uint8 shape;
    }

    function _fee() internal pure virtual returns (uint24);
    function _spacing() internal pure virtual returns (int24);

    function setUp() public virtual override {
        vm.warp(1_800_000_000);
        core = new PoolManager(address(this));
        clearing = new PairClearinghouse(core, address(this));
        NativeTestToken a = new NativeTestToken();
        NativeTestToken b = new NativeTestToken();
        (coin0, coin1) = address(a) < address(b) ? (a, b) : (b, a);
        initialSqrtPrice = 3543191142285914205922034;
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        int24 s = _spacing();
        center = _floor(currentTick, s);
        bytes memory init = abi.encodePacked(type(VennorHook).creationCode, abi.encode(core, address(this)));
        bytes32 salt;
        for (uint256 i;; ++i) {
            salt = bytes32(i);
            address predicted = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(init)))))
            );
            if (uint160(predicted) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS) break;
        }
        liquidityHook = new VennorHook{salt: salt}(core, address(this));
        pool = PoolKey(Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), _fee(), s, IHooks(address(liquidityHook)));
        cap = int24(uint24(_fee() / 100)) - 1;
        policy = VennorTypes.Mandate({
            initialLower: center - 1200, initialUpper: center + 1200,
            minWidth: 2 * s, maxWidth: 4800, maxCenterDeviation: 2400, maxSpotDeviation: cap,
            minRebalanceInterval: 60, oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 10), expiry: uint64(block.timestamp + 30 days),
            maxIdleBps: 10000, minBaseValueBps: 0, maxBaseValueBps: 10000,
            maxActionCostBps: 10000, sessionBudgetQuote: 1e30, roundingToleranceQuote: 1e12
        });
        vault1 = new StrategyVault(core, pool, curatorAddress(true), address(clearing), liquidityHook, policy, address(this));
        vault2 = new StrategyVault(core, pool, curatorAddress(false), address(clearing), liquidityHook, policy, address(this));
        liquidityHook.registerVault(address(vault1));
        liquidityHook.registerVault(address(vault2));
        liquidityHook.seal();
        clearing.registerPair(address(vault1), address(vault2));
        core.initialize(pool, initialSqrtPrice);
        coin0.mint(address(this), 1e30);
        coin1.mint(address(this), 1e30);
        coin0.approve(address(vault1), type(uint256).max);
        coin1.approve(address(vault1), type(uint256).max);
        coin0.approve(address(vault2), type(uint256).max);
        coin1.approve(address(vault2), type(uint256).max);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vault1.deposit(20 ether, 40_000e6, 1 ether, investor1);
        vault2.deposit(20 ether, 40_000e6, 1 ether, investor2);
        router = new PoolSwapTest(core);
        coin0.approve(address(router), type(uint256).max);
        coin1.approve(address(router), type(uint256).max);
        vm.warp(vm.getBlockTimestamp() + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        router.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
    }

    function _floor(int24 t, int24 s) internal pure returns (int24) {
        int24 f = t / s * s;
        if (f > t) f -= s;
        return f;
    }

    function _next(uint256 secs) internal {
        vm.warp(vm.getBlockTimestamp() + secs);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _swapTo(uint160 target) internal {
        (uint160 sqrtPrice,,,) = core.getSlot0(pool.toId());
        if (sqrtPrice == target) return;
        bool down = target < sqrtPrice;
        router.swap(pool, SwapParams(down, -int256(1e27), target), PoolSwapTest.TestSettings(false, false), "");
    }

    function _valueAt(uint160 x) internal view returns (uint256) {
        (uint256 a0, uint256 a1) = vault1.totalAssets();
        return FullMath.mulDiv(a0, FullMath.mulDiv(x, uint256(x) * 1e18, uint256(1) << 192), 1e18) + a1;
    }

    function _settle(Case memory c, uint256 refPrice) internal {
        PairClearinghouse.Intent memory it = intent(true, c.sell0, c.sell, 0);
        it.nonce = nonce;
        it.lower = c.lower;
        it.upper = c.upper;
        it.minPriceWad = refPrice;
        it.maxPriceWad = refPrice;
        it.maxActionCostQuote = type(uint128).max;
        it.maxExplicitFeeQuote = 0;
        uint256 quote = c.sell0
            ? FullMath.mulDivRoundingUp(c.sell, refPrice, 1e18)
            : FullMath.mulDivRoundingUp(c.sell, 1e18, refPrice);
        it.minBuyAmount = quote;
        clearing.executeSingle(it, sign(it, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(quote, 0));
    }

    function _case(uint256 seed) internal view returns (Case memory c) {
        int24 s = _spacing();
        c.r = currentTick + int24(int256(seed % 401)) - 200;
        uint160 lo = TickMath.getSqrtPriceAtTick(c.r);
        uint160 hi = TickMath.getSqrtPriceAtTick(c.r + 1);
        c.x = lo + uint160((seed >> 16) % (hi - lo));
        c.up = (seed >> 48) & 1 == 0;
        c.sell0 = (seed >> 49) & 1 == 0;
        c.sell = c.sell0 ? (seed >> 64) % 2 ether : (seed >> 64) % 4000e6;
        c.oldOut = (seed >> 50) & 1 == 1;
        c.peerClosed = !c.oldOut && (seed >> 51) & 1 == 1;
        int24[4] memory widths = [2 * s, 3 * s, 10 * s, 40 * s];
        int24 w = widths[(seed >> 52) % 4];
        // keeps a far-side range's center within maxCenterDeviation (2400) of either reference
        if (w > 4000) w = 4000 / s * s;
        c.shape = uint8((seed >> 56) % 3);
        int24 p = c.up ? c.r + cap : c.r - cap;
        if (c.shape == 0) {
            // an edge of the new range strictly between X and the pushed spot, when one exists
            if (c.up) {
                c.lower = _floor(c.r, s) + s;
                if (c.lower > p) c.lower = _floor(c.r, s);
                c.upper = c.lower + w;
            } else {
                c.upper = _floor(c.r, s);
                if (c.upper <= p) c.upper = _floor(c.r, s) + s;
                c.lower = c.upper - w;
            }
        } else if (c.shape == 1) {
            c.lower = _floor(c.r, s) - (w / 2) / s * s;
            if (c.lower + w <= c.r) c.lower += s;
            c.upper = c.lower + w;
        } else {
            // one-sided, wholly on the far side of the pushed spot from X
            if (c.up) {
                c.lower = _floor(p, s) + s;
            } else {
                c.lower = _floor(p, s) - w;
            }
            c.upper = c.lower + w;
        }
    }

    /// @dev vault1's old range wholly on the side of X away from the push.
    function _moveOldOut(Case memory c) internal {
        int24 s = _spacing();
        Case memory pre;
        pre.sell0 = c.sell0;
        if (c.up) {
            pre.upper = _floor(c.r, s) - 2 * s;
            pre.lower = pre.upper - 10 * s;
        } else {
            pre.lower = _floor(c.r, s) + 3 * s;
            pre.upper = pre.lower + 10 * s;
        }
        (uint256 refPrice,,) = liquidityHook.read();
        _settle(pre, refPrice);
        nonce++;
    }

    function run(Case memory c, bool push) external returns (uint256 before, uint256 afterValue) {
        _next(61);
        _swapTo(c.x);
        if (c.peerClosed) {
            vm.startPrank(investor2);
            vault2.exit(vault2.balanceOf(investor2), investor2, 0, 0);
            vm.stopPrank();
        }
        _next(3600);
        if (c.oldOut) {
            _moveOldOut(c);
            _next(61);
            _swapTo(c.x);
            _next(3600);
        }
        (uint256 refPrice, int24 refTick,) = liquidityHook.read();
        assertEq(refTick, c.r, "the reference is X's tick");
        before = _valueAt(c.x);
        if (push) {
            // a swap down that ends exactly on a tick boundary leaves the pool one tick below it
            uint160 target = c.up ? TickMath.getSqrtPriceAtTick(c.r + cap + 1) - 1 : TickMath.getSqrtPriceAtTick(c.r - cap) + 1;
            _swapTo(target);
            (, int24 spot,,) = core.getSlot0(pool.toId());
            assertEq(spot, c.up ? c.r + cap : c.r - cap, "pushed to the last admitted tick");
        }
        _settle(c, refPrice);
        if (push) _swapTo(c.x);
        afterValue = _valueAt(c.x);
    }

    struct Tally {
        uint256 done;
        uint256 between;
        int256 minEffect;
        uint256[2] dir;
        uint256[3] shape;
        uint256 oldOut;
        uint256 peerClosed;
        uint256 controlFailed;
        uint256 attackExhausted;
        uint256 attackOther;
        uint256 moved;
        uint256[3] movedShape;
        uint256 movedOldOut;
        uint256 movedPeerClosed;
    }

    /// @dev The inner reason of a hook revert wrapped by the PoolManager, else the revert's selector.
    function _reason(bytes memory ret) internal pure returns (bytes4 r) {
        r = bytes4(ret);
        if (r == 0x90bfb865 && ret.length >= 4 + 32 * 4) {
            bytes memory body = new bytes(ret.length - 4);
            for (uint256 i; i < body.length; ++i) body[i] = ret[i + 4];
            (,, bytes memory inner,) = abi.decode(body, (address, bytes4, bytes, bytes));
            r = bytes4(inner);
        }
    }

    /// @dev Runs `n` fixed seeds without discarding and tallies what ran, by direction, shape, old
    /// position and peer, and why a run did not complete.
    function _coverage(uint256 n) internal returns (Tally memory t) {
        t.minEffect = type(int256).max;
        for (uint256 k; k < n; ++k) {
            Case memory c = _case(uint256(keccak256(abi.encode("review3", k))));
            uint256 snap = vm.snapshotState();
            (bool okC, bytes memory retC) = address(this).call(abi.encodeCall(this.run, (c, false)));
            vm.revertToState(snap);
            if (!okC) {
                ++t.controlFailed;
                console2.log("  control failed with");
                console2.logBytes4(_reason(retC));
                continue;
            }
            snap = vm.snapshotState();
            (bool okA, bytes memory retA) = address(this).call(abi.encodeCall(this.run, (c, true)));
            vm.revertToState(snap);
            if (!okA) {
                if (_reason(retA) == VennorHook.LiquidityExhausted.selector) {
                    ++t.attackExhausted;
                } else {
                    ++t.attackOther;
                    console2.log("  attack failed with");
                    console2.logBytes4(_reason(retA));
                }
                continue;
            }
            (, uint256 a0) = abi.decode(retC, (uint256, uint256));
            (, uint256 a1) = abi.decode(retA, (uint256, uint256));
            int256 effect = int256(a1) - int256(a0);
            ++t.done;
            ++t.dir[c.up ? 0 : 1];
            ++t.shape[c.shape];
            if (c.oldOut) ++t.oldOut;
            if (c.peerClosed) ++t.peerClosed;
            int24 p = c.up ? c.r + cap : c.r - cap;
            if (c.up ? (c.lower > c.r && c.lower <= p) : (c.upper <= c.r && c.upper > p)) ++t.between;
            if (effect < t.minEffect) t.minEffect = effect;
            if (effect > 0) {
                ++t.moved;
                ++t.movedShape[c.shape];
                if (c.oldOut) ++t.movedOldOut;
                if (c.peerClosed) ++t.movedPeerClosed;
            }
        }
    }

    function test_Review3_capCoverage() public {
        Tally memory t = _coverage(64);
        console2.log("fee", uint256(_fee()));
        console2.log("spacing", int256(_spacing()));
        console2.log("completed", t.done);
        console2.log("  up / down", t.dir[0], t.dir[1]);
        console2.log("  shape edge-side / straddle / far-side", t.shape[0], t.shape[1]);
        console2.log("  far-side", t.shape[2]);
        console2.log("  old out / peer closed", t.oldOut, t.peerClosed);
        console2.log("  edge strictly between X and the pushed spot", t.between);
        console2.log("  smallest push effect (token1 atoms)", t.minEffect);
        console2.log("  push effect > 0", t.moved);
        console2.log("    by shape edge-side / straddle", t.movedShape[0], t.movedShape[1]);
        console2.log("    by shape far-side", t.movedShape[2]);
        console2.log("    old out / peer closed", t.movedOldOut, t.movedPeerClosed);
        console2.log("control failed", t.controlFailed);
        console2.log("attack ended LiquidityExhausted / other", t.attackExhausted, t.attackOther);
        assertEq(t.controlFailed, 0, "every control completes");
        assertEq(t.attackOther, 0, "an attack fails only by running the pool dry");
        assertGt(t.dir[0], 0);
        assertGt(t.dir[1], 0);
        assertGt(t.shape[0], 0);
        assertGt(t.shape[1], 0);
        assertGt(t.shape[2], 0);
        assertGt(t.oldOut, 0);
        assertGt(t.peerClosed, 0);
        if (cap >= 1 && _spacing() == 1) assertGt(t.between, 0);
        assertGe(t.minEffect, -3);
        assertGt(t.movedOldOut, 0, "the push reaches the vault with its old position out of range");
        assertGt(t.movedPeerClosed, 0, "the push reaches the vault with its peer Closed");
    }

    function _check(uint256 seed) internal {
        Case memory c = _case(seed);
        uint256 snap = vm.snapshotState();
        (bool okC, bytes memory retC) = address(this).call(abi.encodeCall(this.run, (c, false)));
        vm.revertToState(snap);
        if (!okC) {
            // a configuration the vault refuses in the control (say a range whose install leaves no
            // liquidity) says nothing about the push
            vm.assume(false);
        }
        (uint256 b0, uint256 a0) = abi.decode(retC, (uint256, uint256));
        snap = vm.snapshotState();
        (bool okA, bytes memory retA) = address(this).call(abi.encodeCall(this.run, (c, true)));
        vm.revertToState(snap);
        if (!okA) vm.assume(false);
        (uint256 b1, uint256 a1) = abi.decode(retA, (uint256, uint256));
        assertEq(b0, b1);
        int256 effect = int256(a1) - int256(a0);
        if (effect < -3) {
            console2.log("fee", uint256(_fee()));
            console2.log("spacing", int256(_spacing()));
            console2.log("shape", uint256(c.shape));
            console2.log("up", c.up);
            console2.log("old out", c.oldOut);
            console2.log("peer closed", c.peerClosed);
            console2.log("range lower", int256(c.lower));
            console2.log("range upper", int256(c.upper));
            console2.log("ref tick", int256(c.r));
            console2.log("effect (token1 atoms)", effect);
        }
        assertGe(effect, -3, "the push costs the rebalancing vault no more than rounding");
    }
}

contract Review3CapFee100Spacing1Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 100; }
    function _spacing() internal pure override returns (int24) { return 1; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee200Spacing1Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 200; }
    function _spacing() internal pure override returns (int24) { return 1; }


    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee500Spacing1Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 500; }
    function _spacing() internal pure override returns (int24) { return 1; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee500Spacing10Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 500; }
    function _spacing() internal pure override returns (int24) { return 10; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee3000Spacing1Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 3000; }
    function _spacing() internal pure override returns (int24) { return 1; }


    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee3000Spacing60Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 3000; }
    function _spacing() internal pure override returns (int24) { return 60; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee10000Spacing1Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 10000; }
    function _spacing() internal pure override returns (int24) { return 1; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

contract Review3CapFee10000Spacing200Test is Review3CapBase {
    function _fee() internal pure override returns (uint24) { return 10000; }
    function _spacing() internal pure override returns (int24) { return 200; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }
}

/// @dev The same at the smallest fees with the PoolManager's protocol fee at its maximum (0.1% each
/// way), which takes part of each swap's fee before it reaches the vaults.
abstract contract Review3CapProtocolFeeBase is Review3CapBase {
    function setUp() public override {
        super.setUp();
        core.setProtocolFeeController(address(this));
        core.setProtocolFee(pool, uint24(1000 | (1000 << 12)));
    }
}

contract Review3CapFee100ProtocolFeeTest is Review3CapProtocolFeeBase {
    function _fee() internal pure override returns (uint24) { return 100; }
    function _spacing() internal pure override returns (int24) { return 1; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }

}

contract Review3CapFee200ProtocolFeeTest is Review3CapProtocolFeeBase {
    function _fee() internal pure override returns (uint24) { return 200; }
    function _spacing() internal pure override returns (int24) { return 1; }
    function test_Review3_pushRebalanceReturnAtTheCap(uint256 seed) public { _check(seed); }

}
