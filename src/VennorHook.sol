// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    \\\\         ////
     \\\\       ////
      \\\\             ___  _ __  _ __   ___  _ __
       \\\\   ////    / _ \| '_ \| '_ \ / _ \| '__|
        \\\\ ////    |  __/| | | | | | | (_) | |
         \\\\///      \___||_| |_|_| |_|\___/|_|
          \___/
*/

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary, toBeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {SafeCast} from "v4-core/src/libraries/SafeCast.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault, IReferenceOracle} from "./interfaces/IStrategyVault.sol";

uint160 constant VENNOR_HOOK_FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
    | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
    | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG;

/// @notice Pool-level enforcement for exactly two immutable native-position
/// vault owners, the pool's own rate-limited price reference, and flow fills.
contract VennorHook is BaseHook, IReferenceOracle {
    using PoolIdLibrary for PoolKey;
    using SafeCast for uint256;

    struct Mark {
        int24 tick;
        uint48 observedAt;
        uint48 blockNumber;
        bool tradingOpen;
        uint48 openedAt;
    }

    struct Order {
        bool active;
        bool sellToken0;
        uint64 deadline;
        uint256 limitPriceWad;
    }

    uint256 public constant MAX_TICKS_PER_SECOND = 1;
    uint256 private constant WAD = 1e18;
    uint256 private constant PIPS = 1_000_000;

    address public immutable initializer;
    bool public isSealed;
    mapping(address => bool) public registeredVault;
    uint256 public vaultCount;
    bytes32 public registeredPoolId;
    address public registeredClearinghouse;
    address public registeredOracle;
    address[2] public vaults;
    Mark private _mark;
    Order[2] public orders;
    uint8 private _lastPosted;

    error Unauthorized();
    error RegistrySealed();
    error InvalidRegistry();
    error UnauthorizedVault();
    error InvalidContext();
    error WrongPool();
    error PoolNotOpen();
    error LiquidityExhausted();
    error InvalidOrder();

    event VaultRegistered(address indexed vault, bytes32 indexed poolId);
    event RegistryFinalized(bytes32 indexed poolId);
    event TradingOpened(bytes32 indexed poolId);
    event OrderPosted(address indexed vault, bool sellToken0, uint256 limitPriceWad, uint64 deadline);
    event OrderFilled(address indexed vault, uint256 sold, uint256 bought);
    event OrderCleared(address indexed vault);

    constructor(IPoolManager manager, address initializer_) BaseHook(manager) {
        if (address(manager) == address(0) || initializer_ == address(0)) revert InvalidRegistry();
        initializer = initializer_;
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeRemoveLiquidity = true;
        p.beforeSwap = true;
        p.afterSwap = true;
        p.beforeSwapReturnDelta = true;
    }

    function registerVault(address vault) external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (vault.code.length == 0 || registeredVault[vault] || vaultCount == 2) revert InvalidRegistry();
        IStrategyVault v = IStrategyVault(vault);
        PoolKey memory key = v.poolKey();
        bytes32 id = PoolId.unwrap(key.toId());
        if (
            v.poolManager() != address(poolManager) || address(key.hooks) != address(this) || v.poolId() != id
                || v.curator() == address(0) || v.clearinghouse() == address(0) || key.fee > 1_000_000
                || v.phase() != VennorTypes.Phase.Setup
        ) revert InvalidRegistry();
        if (vaultCount == 0) {
            registeredPoolId = id;
            registeredClearinghouse = v.clearinghouse();
            registeredOracle = v.oracle();
        } else if (
            id != registeredPoolId || v.clearinghouse() != registeredClearinghouse || v.oracle() != registeredOracle
        ) {
            revert InvalidRegistry();
        }
        registeredVault[vault] = true;
        vaults[vaultCount++] = vault;
        emit VaultRegistered(vault, id);
    }

    function seal() external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (vaultCount != 2) revert InvalidRegistry();
        isSealed = true;
        emit RegistryFinalized(registeredPoolId);
    }

    function mark() external view returns (int24 tick, uint48 observedAt, uint48 blockNumber, bool tradingOpen) {
        Mark memory m = _mark;
        return (m.tick, m.observedAt, m.blockNumber, m.tradingOpen);
    }

    /// @notice The second of the swap that opened trading; zero while the pool is closed. Set once.
    function openedAt() external view returns (uint48) {
        return _mark.openedAt;
    }

    /// @notice The mark this block if the pool has been swapped in it; otherwise
    /// the value the block's first swap would record. A price left without
    /// in-range liquidity after trading opens keeps its last backed time.
    function read() external view returns (uint256 priceWad, int24 referenceTick, uint64 updatedAt) {
        Mark memory m = _mark;
        if (m.observedAt == 0) return (0, 0, 0);
        referenceTick = m.tick;
        updatedAt = m.observedAt;
        if (m.blockNumber != block.number) {
            PoolId id = PoolId.wrap(registeredPoolId);
            if (!m.tradingOpen || StateLibrary.getLiquidity(poolManager, id) != 0) {
                (, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
                referenceTick = _clamp(spot, m);
                updatedAt = uint64(block.timestamp);
            }
        }
        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(referenceTick);
        priceWad = FullMath.mulDiv(sqrtPrice, uint256(sqrtPrice) * WAD, uint256(1) << 192);
    }

    /// @notice A registered vault rests its escrowed claims at a limit price, once trading
    /// is open. The fillable amount is the vault's own ERC-6909 allowance to this hook.
    function postOrder(bool sellToken0, uint256 limitPriceWad, uint64 deadline) external {
        uint256 i = _vaultIndex(msg.sender);
        if (!_mark.tradingOpen) revert PoolNotOpen();
        if (limitPriceWad == 0) revert InvalidOrder();
        orders[i] = Order({active: true, sellToken0: sellToken0, deadline: deadline, limitPriceWad: limitPriceWad});
        _lastPosted = uint8(i);
        emit OrderPosted(msg.sender, sellToken0, limitPriceWad, deadline);
    }

    function clearOrder() external {
        delete orders[_vaultIndex(msg.sender)];
        emit OrderCleared(msg.sender);
    }

    /// @notice Fills resting orders at the pre-swap spot price. Called by this hook only,
    /// inside a try with no gas cap: a swap sent with enough gas for the fill fills, and a
    /// fill that reverts for a reason other than gas leaves the swap to the curve.
    function fill(PoolKey calldata key, SwapParams calldata params) external onlySelf returns (BeforeSwapDelta) {
        PoolId id = key.toId();
        (uint160 sqrtPrice, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
        Mark memory m = _mark;
        bool zeroForOne = params.zeroForOne;
        uint160 priceLimit = params.sqrtPriceLimitX96;
        if (
            m.observedAt != block.timestamp || key.fee >= PIPS
                || (zeroForOne
                        ? priceLimit >= sqrtPrice || priceLimit <= TickMath.MIN_SQRT_PRICE || spot > m.tick
                        : priceLimit <= sqrtPrice || priceLimit >= TickMath.MAX_SQRT_PRICE || spot < m.tick)
                || (registeredOracle == address(this) && StateLibrary.getLiquidity(poolManager, id) == 0)
        ) return BeforeSwapDeltaLibrary.ZERO_DELTA;

        bool exactIn = params.amountSpecified < 0;
        uint256 left = uint256(exactIn ? -params.amountSpecified : params.amountSpecified);
        uint256 net = PIPS - key.fee;
        uint256 sellId = (zeroForOne ? key.currency1 : key.currency0).toId();
        uint256 buyId = (zeroForOne ? key.currency0 : key.currency1).toId();
        uint256 first = 1 - _lastPosted;
        uint256 totalIn;
        uint256 totalOut;
        for (uint256 n; n < 2 && left != 0; ++n) {
            uint256 i = n == 0 ? first : 1 - first;
            Order memory order = orders[i];
            if (!order.active || order.sellToken0 == zeroForOne) continue;
            address vault = vaults[i];
            uint256 cap = poolManager.allowance(vault, address(this), sellId);
            if (cap == 0 || block.timestamp > order.deadline) {
                delete orders[i];
                emit OrderCleared(vault);
                continue;
            }
            uint256 paid;
            uint256 out;
            if (exactIn) {
                paid = left;
                out = _convert(FullMath.mulDivRoundingUp(left, net, PIPS), sqrtPrice, zeroForOne, true);
                if (out > cap) {
                    out = cap;
                    paid = FullMath.mulDiv(_convert(cap, sqrtPrice, !zeroForOne, false), PIPS, net);
                    if (paid > left) paid = left;
                }
            } else {
                out = left < cap ? left : cap;
                paid = FullMath.mulDiv(_convert(out, sqrtPrice, !zeroForOne, false), PIPS, net);
            }
            if (
                out == 0
                    || (order.sellToken0
                            ? paid < FullMath.mulDivRoundingUp(out, order.limitPriceWad, WAD)
                            : FullMath.mulDiv(paid, order.limitPriceWad, WAD) < out)
            ) continue;
            poolManager.burn(vault, sellId, out);
            poolManager.mint(vault, buyId, paid);
            totalIn += paid;
            totalOut += out;
            left -= exactIn ? paid : out;
            emit OrderFilled(vault, out, paid);
        }
        if (totalOut == 0) return BeforeSwapDeltaLibrary.ZERO_DELTA;
        return exactIn
            ? toBeforeSwapDelta(totalIn.toInt128(), -totalOut.toInt128())
            : toBeforeSwapDelta(-totalOut.toInt128(), totalIn.toInt128());
    }

    function _beforeInitialize(address sender, PoolKey calldata key, uint160 sqrtPriceX96)
        internal
        override
        returns (bytes4)
    {
        if (!isSealed || sender != initializer) revert Unauthorized();
        _checkPool(key);
        _mark = Mark({
            tick: TickMath.getTickAtSqrtPrice(sqrtPriceX96),
            observedAt: uint48(block.timestamp),
            blockNumber: 0,
            tradingOpen: false,
            openedAt: 0
        });
        return IHooks.beforeInitialize.selector;
    }

    function _beforeAddLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) internal view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta <= 0) revert InvalidContext();
        return IHooks.beforeAddLiquidity.selector;
    }

    function _beforeRemoveLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    ) internal view override returns (bytes4) {
        _authenticate(sender, key, params);
        if (params.liquidityDelta > 0) revert InvalidContext();
        return IHooks.beforeRemoveLiquidity.selector;
    }

    function _beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        Mark memory m = _mark;
        bool changed = !m.tradingOpen;
        if (changed) {
            if (!_ready(vaults[0]) || !_ready(vaults[1])) revert PoolNotOpen();
            m.tradingOpen = true;
            m.openedAt = uint48(block.timestamp);
            emit TradingOpened(PoolId.unwrap(key.toId()));
        }
        if (m.blockNumber != block.number) {
            changed = true;
            m.blockNumber = uint48(block.number);
            PoolId id = key.toId();
            if (StateLibrary.getLiquidity(poolManager, id) != 0) {
                (, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
                m.tick = _clamp(spot, m);
                m.observedAt = uint48(block.timestamp);
            }
        }
        if (changed) _mark = m;
        bool zeroForOne = params.zeroForOne;
        // An order is on the opposite side when the vault sells the token the swapper buys.
        // No gas floor or cap: a swap sent with enough gas for the fill fills. A fill that
        // reverts for a reason other than gas leaves the swap to the pool.
        if (
            (orders[0].active && orders[0].sellToken0 != zeroForOne)
                || (orders[1].active && orders[1].sellToken0 != zeroForOne)
        ) {
            try this.fill(key, params) returns (BeforeSwapDelta delta) {
                return (IHooks.beforeSwap.selector, delta, 0);
            } catch {}
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(address, PoolKey calldata key, SwapParams calldata, BalanceDelta, bytes calldata)
        internal
        view
        override
        returns (bytes4, int128)
    {
        if (registeredOracle == address(this) && StateLibrary.getLiquidity(poolManager, key.toId()) == 0) {
            revert LiquidityExhausted();
        }
        return (IHooks.afterSwap.selector, 0);
    }

    /// @dev A Closed vault is ready. A vault in Setup is ready once its mandate expired, since it
    /// can then never activate. An Active vault is ready only while it is openable: its curator's
    /// consent live, management not paused, its mandate not expired and its reference passing the
    /// activation check, all checked here at the first swap, the moment the price can first move.
    function _ready(address vault) private view returns (bool) {
        IStrategyVault v = IStrategyVault(vault);
        VennorTypes.Phase phase = v.phase();
        if (phase == VennorTypes.Phase.Closed) return true;
        if (phase == VennorTypes.Phase.Setup) return block.timestamp > v.mandate().expiry;
        return v.openable();
    }

    function _clamp(int24 spot, Mark memory m) private view returns (int24) {
        int256 step = int256((block.timestamp - m.observedAt) * MAX_TICKS_PER_SECOND);
        int256 lo = int256(m.tick) - step;
        int256 hi = int256(m.tick) + step;
        if (spot < lo) return int24(lo);
        if (spot > hi) return int24(hi);
        return spot;
    }

    /// @dev Converts an amount of one token into the other at the spot price in one
    /// full-precision step; above 2^128 the squared price is taken in X128 rounded
    /// the same way as the result.
    function _convert(uint256 amount, uint160 sqrtPrice, bool fromToken0, bool up) private pure returns (uint256) {
        uint256 num;
        uint256 den;
        if (sqrtPrice <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtPrice) * sqrtPrice;
            (num, den) = fromToken0 ? (ratioX192, uint256(1) << 192) : (uint256(1) << 192, ratioX192);
        } else {
            uint256 ratioX128 = fromToken0 == up
                ? FullMath.mulDivRoundingUp(sqrtPrice, sqrtPrice, uint256(1) << 64)
                : FullMath.mulDiv(sqrtPrice, sqrtPrice, uint256(1) << 64);
            (num, den) = fromToken0 ? (ratioX128, uint256(1) << 128) : (uint256(1) << 128, ratioX128);
        }
        return up ? FullMath.mulDivRoundingUp(amount, num, den) : FullMath.mulDiv(amount, num, den);
    }

    function _vaultIndex(address vault) private view returns (uint256) {
        if (!isSealed || !registeredVault[vault]) revert UnauthorizedVault();
        return vaults[0] == vault ? 0 : 1;
    }

    function _authenticate(address sender, PoolKey calldata key, ModifyLiquidityParams calldata params) private view {
        if (!isSealed || !registeredVault[sender]) revert UnauthorizedVault();
        _checkPool(key);
        VennorTypes.HookContext memory context = IStrategyVault(sender).hookContext();
        if (
            !context.armed || context.sessionId == bytes32(0) || context.mode == VennorTypes.Mode.None
                || context.lower != params.tickLower || context.upper != params.tickUpper
                || context.liquidityDelta != params.liquidityDelta || context.salt != params.salt
                || (context.mode == VennorTypes.Mode.Activate && params.liquidityDelta <= 0)
                || (context.mode == VennorTypes.Mode.Exit && params.liquidityDelta > 0)
        ) revert InvalidContext();
    }

    function _checkPool(PoolKey memory key) private view {
        if (PoolId.unwrap(key.toId()) != registeredPoolId) revert WrongPool();
    }
}
