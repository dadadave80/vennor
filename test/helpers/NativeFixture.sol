// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {StrategyVault} from "../../src/StrategyVault.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "../../src/VennorHook.sol";
import {VennorTypes} from "../../src/VennorTypes.sol";
import {PairClearinghouse} from "../../src/PairClearinghouse.sol";
import {IReferenceOracle} from "../../src/interfaces/IStrategyVault.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {consentAndActivate} from "./OpenConsent.sol";

/// @dev Test assets and an explicitly controlled test oracle. Neither is a
/// production token or price adapter. Metadata is assigned after address sorting.
contract NativeTestToken is ERC20 {
    uint8 private precision;
    constructor() ERC20("Local fixture asset", "FIXTURE") {}
    function setDecimals(uint8 value) external { precision = value; }
    function decimals() public view override returns (uint8) { return precision; }
    function mint(address to, uint256 value) external { _mint(to, value); }
}

contract NativeTestOracle is IReferenceOracle {
    uint256 private quote;
    int24 private refTick;
    uint64 private timestamp;
    function set(uint256 p, int24 t, uint64 updated) external { quote = p; refTick = t; timestamp = updated; }
    function read() external view returns (uint256, int24, uint64) { return (quote, refTick, timestamp); }
}

abstract contract NativeFixture is Test {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for PoolManager;

    PoolManager internal core;
    NativeTestToken internal coin0;
    NativeTestToken internal coin1;
    NativeTestOracle internal refFeed;
    VennorHook internal liquidityHook;
    StrategyVault internal vault1;
    StrategyVault internal vault2;
    PairClearinghouse internal clearing;
    PoolKey internal pool;
    VennorTypes.Mandate internal policy;
    uint160 internal initialSqrtPrice;
    int24 internal currentTick;
    int24 internal center;
    uint256 internal constant QUOTE = 2e9;
    uint256 internal constant MANAGER_KEY_1 = 0xA11CE;
    uint256 internal constant MANAGER_KEY_2 = 0xB0B;
    address internal investor1 = address(0x1111);
    address internal investor2 = address(0x2222);

    function setUp() public virtual {
        _setUpActive();
        _openTrading();
    }

    /// @dev Both vaults seeded and activated, the oracle fresh, trading not yet open.
    function _setUpActive() internal {
        _setUpSeeded();
        vm.warp(block.timestamp + 11);
        consentAndActivate(vm, vault1);
        consentAndActivate(vm, vault2);
        vm.warp(block.timestamp + 61);
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
    }

    /// @dev The first swap: 1 wei of token0 in, which the pool fee takes whole, so the price does not
    /// move. It latches trading open, so orders can rest. The next block starts a fresh mark.
    function _openTrading() internal {
        PoolSwapTest opener = new PoolSwapTest(core);
        coin0.mint(address(this), 1);
        coin0.approve(address(opener), 1);
        opener.swap(pool, SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), "");
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _setUpSeeded() internal {
        vm.warp(1_800_000_000);
        core = new PoolManager(address(this));
        clearing = new PairClearinghouse(core, address(this));
        NativeTestToken x = makeToken();
        NativeTestToken y = makeToken();
        (coin0, coin1) = address(x) < address(y) ? (x, y) : (y, x);
        coin0.setDecimals(18);
        coin1.setDecimals(6);
        refFeed = new NativeTestOracle();
        initialSqrtPrice = uint160(Math.sqrt(FullMath.mulDiv(QUOTE, uint256(1) << 192, 1e18)));
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        center = currentTick / 60 * 60;
        if (center > currentTick) center -= 60;
        refFeed.set(QUOTE, currentTick, uint64(block.timestamp));
        bytes memory init = abi.encodePacked(type(VennorHook).creationCode, abi.encode(core, address(this)));
        bytes32 initHash = keccak256(init);
        bytes32 salt;
        for (uint256 i; ; ++i) {
            salt = bytes32(i);
            address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
            if (uint160(predicted) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS) break;
        }
        liquidityHook = new VennorHook{salt: salt}(core, address(this));
        pool = PoolKey(Currency.wrap(address(coin0)), Currency.wrap(address(coin1)), 3000, 60, IHooks(address(liquidityHook)));
        policy = VennorTypes.Mandate({
            initialLower: center - 1200, initialUpper: center + 1200,
            minWidth: 120, maxWidth: 3600, maxCenterDeviation: 1200, maxSpotDeviation: 600,
            minRebalanceInterval: 60, oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 10), expiry: uint64(block.timestamp + 7 days),
            maxIdleBps: 2000, minBaseValueBps: 1500, maxBaseValueBps: 8500,
            maxActionCostBps: 100, sessionBudgetQuote: 1000e6, roundingToleranceQuote: 10
        });
        vault1 = new StrategyVault(core, pool, curatorAddress(true), address(clearing), refFeed, _mandate(true), address(this));
        vault2 = new StrategyVault(core, pool, curatorAddress(false), address(clearing), refFeed, _mandate(false), address(this));
        liquidityHook.registerVault(address(vault1));
        liquidityHook.registerVault(address(vault2));
        liquidityHook.seal();
        clearing.registerPair(address(vault1), address(vault2));
        core.initialize(pool, initialSqrtPrice);
        coin0.mint(address(this), 1000 ether);
        coin1.mint(address(this), 2_000_000e6);
        coin0.approve(address(vault1), type(uint256).max);
        coin1.approve(address(vault1), type(uint256).max);
        coin0.approve(address(vault2), type(uint256).max);
        coin1.approve(address(vault2), type(uint256).max);
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        vault1.deposit(20 ether, 40_000e6, 1 ether, investor1);
        vault2.deposit(20 ether, 40_000e6, 1 ether, investor2);
    }

    /// @dev Lets a fixture give one vault a mandate other than `policy`.
    function _mandate(bool) internal view virtual returns (VennorTypes.Mandate memory) {
        return policy;
    }

    function curatorAddress(bool first) internal view virtual returns (address) {
        return vm.addr(first ? MANAGER_KEY_1 : MANAGER_KEY_2);
    }

    function makeToken() internal virtual returns (NativeTestToken) {
        return new NativeTestToken();
    }

    function intent(bool first, bool sell0, uint256 sellAmount, uint256 minBuy)
        internal view returns (PairClearinghouse.Intent memory a)
    {
        StrategyVault v = first ? vault1 : vault2;
        a = PairClearinghouse.Intent({
            vault: address(v), poolId: PoolId.unwrap(pool.toId()), policyHash: v.policyHash(),
            positionEpoch: v.positionEpoch(), nonce: 1, validAfter: uint64(block.timestamp),
            deadline: uint64(block.timestamp + 600),
            lower: center - 1200 + (sell0 ? int24(-120) : int24(120)),
            upper: center + 1200 + (sell0 ? int24(-120) : int24(120)),
            sellToken0: sell0, sellAmount: sellAmount, minBuyAmount: minBuy,
            minLiquidity: 1, maxActionCostQuote: 100e6, maxExplicitFeeQuote: 5e6,
            minPriceWad: QUOTE, maxPriceWad: QUOTE
        });
    }

    function sign(PairClearinghouse.Intent memory a, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, clearing.hashIntent(a));
        return abi.encodePacked(r, s, v);
    }

    function signFlow(PairClearinghouse.Intent memory a, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, clearing.hashFlowIntent(a));
        return abi.encodePacked(r, s, v);
    }

    function executePair(PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b,
        PairClearinghouse.FillPlan memory fill) internal returns (bytes32)
    {
        return clearing.execute(a, b, sign(a, MANAGER_KEY_1), sign(b, MANAGER_KEY_2), fill);
    }

    function pair() internal view returns (PairClearinghouse.Intent memory a, PairClearinghouse.Intent memory b) {
        a = intent(true, true, 1 ether, 1990e6);
        b = intent(false, false, 1600e6, 0.79 ether);
    }

    function snapshot(StrategyVault v, address holder, uint256 nonce) internal view returns (bytes32) {
        (uint256 total0, uint256 total1) = v.totalAssets();
        (uint256 price, int24 tick, uint64 updated) = v.sessionReference();
        VennorTypes.Position memory position = v.position();
        (uint128 liquidity, uint256 growth0, uint256 growth1) =
            core.getPositionInfo(pool.toId(), address(v), position.lower, position.upper, bytes32(0));
        bytes32 inventory = keccak256(abi.encode(
            total0, total1, coin0.balanceOf(address(v)), coin1.balanceOf(address(v)),
            position, liquidity, growth0, growth1, v.totalSupply(), v.balanceOf(holder)
        ));
        return keccak256(abi.encode(
            inventory, v.phase(), v.managementPaused(), v.positionEpoch(), v.lastRebalanceAt(),
            v.remainingBudgetQuote(), v.hookContext(), price, tick, updated, clearing.nonceUsed(address(v), nonce)
        ));
    }

    function crossedFill() internal pure returns (PairClearinghouse.FillPlan memory) {
        return PairClearinghouse.FillPlan(true, 398_800_000, 0, 0, 0);
    }
}
