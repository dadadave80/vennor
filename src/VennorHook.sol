// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";

// External: Uniswap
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

// Internal
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault} from "./interfaces/IStrategyVault.sol";
import {IReferenceOracle} from "./interfaces/IReferenceOracle.sol";

uint160 constant VENNOR_HOOK_FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
    | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
    | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG;

/*
__________                                               ____________
\ \ \ \ \ `-.__                                   _.-'' / / / / // //
 \ \ \ \ \ \ \ `-.                              .' / / / / / / // //
  \ \ \ \ \ \ \ \ \                            / / / / / / / // //
   \ \ \ \ \ \ \ \ \                          / / / / / / / // //
    \ \ \ \ \ \ \ \ \                        /_/_/_/_/_/_/_//_//
     \ \ \ \ \ \ \ \ \
      \ \ \ \ \ \ \ \ \                    _ _ _ _ _ _ _ __ __
       \ \ \ \ \ \ \ \ \                  / / / / / / / // //
        \ \ \ \ \ \ \ \ \                / / / / / / / // //
         \ \ \ \ \ \ \ \ \              / / / / / / / // //
          \ \ \ \ \ \ \ \ \            / / / / / / / // //
           \ \ \ \ \ \ \ \ \          / / / / / / / // //
            \ \ \ \ \ \ \ \ \        / / / / / / / // //
             \ \ \ \ \ \ \ \ \      / / / / / / / // //
              \ \ \ \ \ \ \ \ \    / / / / / / / // //
               \ \ \ \ \ \ \ \ \___/ / / / / / / // //
                \ \ \ \ \ \ \ \___/ / / / / / / // //
                 \ \ \ \ \ \ \___/ / / / / / / // //
                  \ \ \ \ \ \___/ / / / / / / // //
                   \ \ \ \ \___/ / / / / / / // //
                    \ \ \ \___/ / / / / / / // //
                     \ \ \__.' / / / / / / // //
                      \ \ \  .' / / / / / // //
                       \ \ \ | | | | | | // //
                       | | | | | | | | | || /|
                       | | | | | | | | | ||.'
                       |_|_|_|_|_|_|_|_|_.'
*/

/// @title VennorHook
/// @notice Pool-level enforcement for exactly two immutable native-position
/// vault owners, the pool's own rate-limited price reference, and flow fills.
contract VennorHook is BaseHook, IReferenceOracle {
    using PoolIdLibrary for PoolKey;
    using SafeCast for uint256;

    //*//////////////////////////////////////////////////////////////////////////
    //                              STATE VARIABLES
    //////////////////////////////////////////////////////////////////////////*//

    uint256 public constant MAX_TICKS_PER_SECOND = 1;
    uint256 private constant WAD = 1e18;
    uint256 private constant PIPS = 1_000_000;

    address public immutable initializer;
    bool public isSealed;
    mapping(address _vault => bool registered_) public registeredVault;
    uint256 public vaultCount;
    bytes32 public registeredPoolId;
    address public registeredClearinghouse;
    address public registeredOracle;
    address[2] public vaults;
    VennorTypes.Mark private poolMark;
    VennorTypes.Order[2] public orders;
    uint8 private lastPosted;

    //*//////////////////////////////////////////////////////////////////////////
    //                                   ERRORS
    //////////////////////////////////////////////////////////////////////////*//

    error Unauthorized();
    error RegistrySealed();
    error InvalidRegistry();
    error UnauthorizedVault();
    error InvalidContext();
    error WrongPool();
    error PoolNotOpen();
    error LiquidityExhausted();
    error InvalidOrder();

    //*//////////////////////////////////////////////////////////////////////////
    //                                   EVENTS
    //////////////////////////////////////////////////////////////////////////*//

    event VaultRegistered(address indexed vault, bytes32 indexed poolId);
    event RegistryFinalized(bytes32 indexed poolId);
    event TradingOpened(bytes32 indexed poolId);
    event OrderPosted(address indexed vault, bool sellToken0, uint256 limitPriceWad, uint64 deadline);
    event OrderFilled(address indexed vault, uint256 sold, uint256 bought);
    event OrderCleared(address indexed vault);

    //*//////////////////////////////////////////////////////////////////////////
    //                                CONSTRUCTOR
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Binds the hook to its pool manager and assigns one-time registry setup.
    /// @param _manager Uniswap v4 manager for the pair's pool.
    /// @param _initializer Account authorized to register the vaults, seal the registry and initialize the pool.
    constructor(IPoolManager _manager, address _initializer) BaseHook(_manager) {
        if (address(_manager) == address(0) || _initializer == address(0)) revert InvalidRegistry();
        initializer = _initializer;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                              HOOK PERMISSIONS
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Returns the v4 callbacks enabled by this hook.
    /// @inheritdoc BaseHook
    /// @return permissions_ Callbacks required for registry enforcement, price observations and vault fills.
    function getHookPermissions() public pure override returns (Hooks.Permissions memory permissions_) {
        permissions_.beforeInitialize = true;
        permissions_.beforeAddLiquidity = true;
        permissions_.beforeRemoveLiquidity = true;
        permissions_.beforeSwap = true;
        permissions_.afterSwap = true;
        permissions_.beforeSwapReturnDelta = true;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                               VAULT REGISTRY
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Registers one of the two setup-phase vaults. Only the initializer can register a vault.
    /// @param _vault Vault whose pool, clearinghouse and oracle must agree with its peer.
    function registerVault(address _vault) external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (_vault.code.length == 0 || registeredVault[_vault] || vaultCount == 2) revert InvalidRegistry();
        IStrategyVault v = IStrategyVault(_vault);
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
        registeredVault[_vault] = true;
        vaults[vaultCount++] = _vault;
        emit VaultRegistered(_vault, id);
    }

    /// @notice Permanently closes registration after the initializer has registered both vaults.
    function seal() external {
        if (msg.sender != initializer) revert Unauthorized();
        if (isSealed) revert RegistrySealed();
        if (vaultCount != 2) revert InvalidRegistry();
        isSealed = true;
        emit RegistryFinalized(registeredPoolId);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                              PRICE REFERENCE
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Returns the last stored price observation and trading state.
    /// @return tick_ Stored reference tick after rate limiting.
    /// @return observedAt_ Unix timestamp of the stored tick, or zero before initialization.
    /// @return blockNumber_ Last block processed by the pre-swap hook, or zero before the first swap.
    /// @return tradingOpen_ Whether a swap has opened trading for this pool.
    function mark() external view returns (int24 tick_, uint48 observedAt_, uint48 blockNumber_, bool tradingOpen_) {
        VennorTypes.Mark memory m = poolMark;
        return (m.tick, m.observedAt, m.blockNumber, m.tradingOpen);
    }

    /// @notice The second of the swap that opened trading; zero while the pool is closed. Set once.
    /// @return openedAt_ Unix timestamp of the first swap, or zero before trading opens.
    function openedAt() external view returns (uint48 openedAt_) {
        return poolMark.openedAt;
    }

    /// @notice The mark this block if the pool has been swapped in it; otherwise
    /// the value the block's first swap would record. A price left without
    /// in-range liquidity after trading opens keeps its last backed time.
    /// @inheritdoc IReferenceOracle
    /// @return priceWad_ Token1 atoms per token0 atom, scaled by 1e18.
    /// @return referenceTick_ Rate-limited tick used to derive the price.
    /// @return updatedAt_ Unix timestamp of the observation, or zero before initialization.
    function read() external view returns (uint256 priceWad_, int24 referenceTick_, uint64 updatedAt_) {
        VennorTypes.Mark memory m = poolMark;
        if (m.observedAt == 0) return (0, 0, 0);
        referenceTick_ = m.tick;
        updatedAt_ = m.observedAt;
        if (m.blockNumber != block.number) {
            PoolId id = PoolId.wrap(registeredPoolId);
            if (!m.tradingOpen || StateLibrary.getLiquidity(poolManager, id) != 0) {
                (, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
                referenceTick_ = _clamp(spot, m);
                updatedAt_ = uint64(block.timestamp);
            }
        }
        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(referenceTick_);
        priceWad_ = FullMath.mulDiv(sqrtPrice, uint256(sqrtPrice) * WAD, uint256(1) << 192);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                VAULT ORDERS
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice A registered vault rests its escrowed claims at a limit price, once trading
    /// is open. The fillable amount is the vault's own ERC-6909 allowance to this hook.
    /// @param _sellToken0 True to sell token0, false to sell token1.
    /// @param _limitPriceWad Token1 atoms per token0 atom scaled by 1e18. A token0 seller sets a floor and a token1 seller sets a ceiling.
    /// @param _deadline Last Unix timestamp at which the hook may fill the order.
    function postOrder(bool _sellToken0, uint256 _limitPriceWad, uint64 _deadline) external {
        uint256 i = _vaultIndex(msg.sender);
        if (!poolMark.tradingOpen) revert PoolNotOpen();
        if (_limitPriceWad == 0) revert InvalidOrder();
        orders[i] = VennorTypes.Order({active: true, sellToken0: _sellToken0, deadline: _deadline, limitPriceWad: _limitPriceWad});
        lastPosted = uint8(i);
        emit OrderPosted(msg.sender, _sellToken0, _limitPriceWad, _deadline);
    }

    /// @notice Removes the calling registered vault's order from the hook.
    function clearOrder() external {
        delete orders[_vaultIndex(msg.sender)];
        emit OrderCleared(msg.sender);
    }

    /// @notice Fills resting orders at the pre-swap spot price. Called by this hook only,
    /// inside a try with no gas cap: a swap sent with enough gas for the fill fills, and a
    /// fill that reverts for a reason other than gas leaves the swap to the curve.
    /// @param _key Pool key supplied by the pre-swap callback.
    /// @param _params Swap direction, specified amount and price limit supplied by the pool manager.
    /// @return swapDelta_ Specified and unspecified currency deltas for all vault fills, or zero if none filled.
    function fill(PoolKey calldata _key, SwapParams calldata _params) external onlySelf returns (BeforeSwapDelta swapDelta_) {
        PoolId id = _key.toId();
        (uint160 sqrtPrice, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
        VennorTypes.Mark memory m = poolMark;
        bool zeroForOne = _params.zeroForOne;
        uint160 priceLimit = _params.sqrtPriceLimitX96;
        if (
            m.observedAt != block.timestamp || _key.fee >= PIPS
                || (zeroForOne
                        ? priceLimit >= sqrtPrice || priceLimit <= TickMath.MIN_SQRT_PRICE || spot > m.tick
                        : priceLimit <= sqrtPrice || priceLimit >= TickMath.MAX_SQRT_PRICE || spot < m.tick)
                || (registeredOracle == address(this) && StateLibrary.getLiquidity(poolManager, id) == 0)
        ) return BeforeSwapDeltaLibrary.ZERO_DELTA;

        bool exactIn = _params.amountSpecified < 0;
        uint256 left = uint256(exactIn ? -_params.amountSpecified : _params.amountSpecified);
        uint256 net = PIPS - _key.fee;
        uint256 sellId = (zeroForOne ? _key.currency1 : _key.currency0).toId();
        uint256 buyId = (zeroForOne ? _key.currency0 : _key.currency1).toId();
        uint256 first = 1 - lastPosted;
        uint256 totalIn;
        uint256 totalOut;
        for (uint256 n; n < 2 && left != 0; ++n) {
            uint256 i = n == 0 ? first : 1 - first;
            VennorTypes.Order memory order = orders[i];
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

    //*//////////////////////////////////////////////////////////////////////////
    //                                 HOOK LOGIC
    //////////////////////////////////////////////////////////////////////////*//

    function _beforeInitialize(address _sender, PoolKey calldata _key, uint160 _sqrtPriceX96)
        internal
        override
        returns (bytes4 selector_)
    {
        if (!isSealed || _sender != initializer) revert Unauthorized();
        _checkPool(_key);
        poolMark = VennorTypes.Mark({
            tick: TickMath.getTickAtSqrtPrice(_sqrtPriceX96),
            observedAt: uint48(block.timestamp),
            blockNumber: 0,
            tradingOpen: false,
            openedAt: 0
        });
        return IHooks.beforeInitialize.selector;
    }

    function _beforeAddLiquidity(
        address _sender,
        PoolKey calldata _key,
        ModifyLiquidityParams calldata _params,
        bytes calldata _hookData
    ) internal view override returns (bytes4 selector_) {
        _authenticate(_sender, _key, _params);
        if (_params.liquidityDelta <= 0) revert InvalidContext();
        return IHooks.beforeAddLiquidity.selector;
    }

    function _beforeRemoveLiquidity(
        address _sender,
        PoolKey calldata _key,
        ModifyLiquidityParams calldata _params,
        bytes calldata _hookData
    ) internal view override returns (bytes4 selector_) {
        _authenticate(_sender, _key, _params);
        if (_params.liquidityDelta > 0) revert InvalidContext();
        return IHooks.beforeRemoveLiquidity.selector;
    }

    function _beforeSwap(address _sender, PoolKey calldata _key, SwapParams calldata _params, bytes calldata _hookData)
        internal
        override
        returns (bytes4 selector_, BeforeSwapDelta delta_, uint24 lpFeeOverride_)
    {
        VennorTypes.Mark memory m = poolMark;
        bool changed = !m.tradingOpen;
        if (changed) {
            if (!_ready(vaults[0]) || !_ready(vaults[1])) revert PoolNotOpen();
            m.tradingOpen = true;
            m.openedAt = uint48(block.timestamp);
            emit TradingOpened(PoolId.unwrap(_key.toId()));
        }
        if (m.blockNumber != block.number) {
            changed = true;
            m.blockNumber = uint48(block.number);
            PoolId id = _key.toId();
            if (StateLibrary.getLiquidity(poolManager, id) != 0) {
                (, int24 spot,,) = StateLibrary.getSlot0(poolManager, id);
                m.tick = _clamp(spot, m);
                m.observedAt = uint48(block.timestamp);
            }
        }
        if (changed) poolMark = m;
        bool zeroForOne = _params.zeroForOne;
        // An order is on the opposite side when the vault sells the token the swapper buys.
        // No gas floor or cap: a swap sent with enough gas for the fill fills. A fill that
        // reverts for a reason other than gas leaves the swap to the pool.
        if (
            (orders[0].active && orders[0].sellToken0 != zeroForOne)
                || (orders[1].active && orders[1].sellToken0 != zeroForOne)
        ) {
            try this.fill(_key, _params) returns (BeforeSwapDelta delta) {
                return (IHooks.beforeSwap.selector, delta, 0);
            } catch {}
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(address _sender, PoolKey calldata _key, SwapParams calldata _params, BalanceDelta _delta, bytes calldata _hookData)
        internal
        view
        override
        returns (bytes4 selector_, int128 unspecifiedDelta_)
    {
        if (registeredOracle == address(this) && StateLibrary.getLiquidity(poolManager, _key.toId()) == 0) {
            revert LiquidityExhausted();
        }
        return (IHooks.afterSwap.selector, 0);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                              INTERNAL HELPERS
    //////////////////////////////////////////////////////////////////////////*//

    /// @dev A Closed vault is ready. A vault in Setup is ready once its mandate expired, since it
    /// can then never activate. An Active vault is ready only while it is openable: its curator's
    /// consent live, management not paused, its mandate not expired and its reference passing the
    /// activation check, all checked here at the first swap, the moment the price can first move.
    function _ready(address _vault) private view returns (bool ready_) {
        IStrategyVault v = IStrategyVault(_vault);
        VennorTypes.Phase phase = v.phase();
        if (phase == VennorTypes.Phase.Closed) return true;
        if (phase == VennorTypes.Phase.Setup) return block.timestamp > v.mandate().expiry;
        return v.openable();
    }

    function _clamp(int24 _spot, VennorTypes.Mark memory _m) private view returns (int24 clampedTick_) {
        int256 step = int256((block.timestamp - _m.observedAt) * MAX_TICKS_PER_SECOND);
        int256 lo = int256(_m.tick) - step;
        int256 hi = int256(_m.tick) + step;
        if (_spot < lo) return int24(lo);
        if (_spot > hi) return int24(hi);
        return _spot;
    }

    /// @dev Converts an amount of one token into the other at the spot price in one
    /// full-precision step; above 2^128 the squared price is taken in X128 rounded
    /// the same way as the result.
    function _convert(uint256 _amount, uint160 _sqrtPrice, bool _fromToken0, bool _up) private pure returns (uint256 convertedAmount_) {
        uint256 num;
        uint256 den;
        if (_sqrtPrice <= type(uint128).max) {
            uint256 ratioX192 = uint256(_sqrtPrice) * _sqrtPrice;
            (num, den) = _fromToken0 ? (ratioX192, uint256(1) << 192) : (uint256(1) << 192, ratioX192);
        } else {
            uint256 ratioX128 = _fromToken0 == _up
                ? FullMath.mulDivRoundingUp(_sqrtPrice, _sqrtPrice, uint256(1) << 64)
                : FullMath.mulDiv(_sqrtPrice, _sqrtPrice, uint256(1) << 64);
            (num, den) = _fromToken0 ? (ratioX128, uint256(1) << 128) : (uint256(1) << 128, ratioX128);
        }
        return _up ? FullMath.mulDivRoundingUp(_amount, num, den) : FullMath.mulDiv(_amount, num, den);
    }

    function _vaultIndex(address _vault) private view returns (uint256 index_) {
        if (!isSealed || !registeredVault[_vault]) revert UnauthorizedVault();
        return vaults[0] == _vault ? 0 : 1;
    }

    function _authenticate(address _sender, PoolKey calldata _key, ModifyLiquidityParams calldata _params) private view {
        if (!isSealed || !registeredVault[_sender]) revert UnauthorizedVault();
        _checkPool(_key);
        VennorTypes.HookContext memory context = IStrategyVault(_sender).hookContext();
        if (
            !context.armed || context.sessionId == bytes32(0) || context.mode == VennorTypes.Mode.None
                || context.lower != _params.tickLower || context.upper != _params.tickUpper
                || context.liquidityDelta != _params.liquidityDelta || context.salt != _params.salt
                || (context.mode == VennorTypes.Mode.Activate && _params.liquidityDelta <= 0)
                || (context.mode == VennorTypes.Mode.Exit && _params.liquidityDelta > 0)
        ) revert InvalidContext();
    }

    function _checkPool(PoolKey memory _key) private view {
        if (PoolId.unwrap(_key.toId()) != registeredPoolId) revert WrongPool();
    }
}
