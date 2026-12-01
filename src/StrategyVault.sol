// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault, IReferenceOracle, IVennorHook} from "./interfaces/IStrategyVault.sol";

/// @notice Fixed-cohort, two-asset shares with one native v4 position per vault.
/// @dev This is deliberately not ERC-4626. Management authority cannot change
/// the mandate, withdraw shareholder assets, or block an in-kind exit.
contract StrategyVault is ERC20, ReentrancyGuard, IUnlockCallback, IStrategyVault {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;
    using BalanceDeltaLibrary for BalanceDelta;

    uint256 private constant WAD = 1e18;
    uint256 private constant BPS = 10_000;
    uint256 private constant Q96 = 1 << 96;
    uint256 private constant Q128 = 1 << 128;
    /// @dev The most one PoolManager burn or take accepts (its amounts are int128).
    uint256 private constant MAX_REDEEM = uint256(uint128(type(int128).max));
    /// @notice The longest window a curator's consent to open may run from the time it is given.
    uint256 public constant MAX_OPEN_CONSENT = 1 hours;

    address public immutable override token0;
    address public immutable override token1;
    address public immutable override curator;
    address public immutable override clearinghouse;
    address public immutable override poolManager;
    address public immutable override oracle;
    address public immutable bootstrapper;
    bytes32 public immutable override poolId;
    bytes32 public immutable override policyHash;
    IPoolManager private immutable _manager;

    PoolKey private _key;
    VennorTypes.Mandate private _policy;
    VennorTypes.Position private _position;
    VennorTypes.HookContext private _context;
    VennorTypes.Mode private _mode;
    bytes32 private _sessionId;
    bool private _prepared;
    bool private _installed;
    uint256 private _before0;
    uint256 private _before1;
    uint256 private _referencePrice;
    int24 private _referenceTick;
    uint64 private _referenceTime;

    VennorTypes.Phase public override phase;
    uint256 public override positionEpoch;
    uint256 public override remainingBudgetQuote;
    bool public override managementPaused;
    uint64 public lastRebalanceAt;
    /// @notice Until this time (inclusive) the curator consents to the vault opening at the
    /// pool's current price: activate needs it, and the hook needs it to open trading.
    uint48 public override openConsentUntil;

    struct Flow {
        bool open;
        bool sellToken0;
        uint64 deadline;
        uint256 sellStart;
        uint256 priceWad;
        bytes32 id;
    }

    Flow public override flow;
    bytes32 private _sweptId;
    uint256 private _sweptSold;
    uint256 private _sweptBought;
    uint256 private _flowLoss;
    /// @dev The hook's unspent allowance that a pause withdrew while the flow was open.
    uint256 private _flowHeld;
    /// @dev Claims of the flow's buy token this vault already held when the flow opened.
    uint256 private _flowBuyBase;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidRange();
    error InvalidReference();
    error InvalidState();
    error SubscriptionClosed();
    error ZeroAmount();
    error MinimumNotMet();
    error HookNotSealed();
    error UnsupportedTokenBehavior();
    error TooSoon();
    error MandateExpired();
    error ManagementPaused();
    error StaleEpoch();
    error InventoryLimitExceeded();
    error CostLimitExceeded();
    error UnreconciledLoss();
    error LiquidityOverflow();
    error OpenNotApproved();

    event Subscribed(
        address indexed account, address indexed receiver, uint256 shares, uint256 amount0, uint256 amount1
    );
    event Activated(uint128 liquidity, uint256 positionEpoch);
    event Redeemed(address indexed account, address indexed receiver, uint256 shares, uint256 amount0, uint256 amount1);
    event SessionFinished(
        bytes32 indexed batchId, uint256 chargedCostQuote, uint256 remainingBudgetQuote, uint256 positionEpoch
    );
    event ManagementPauseChanged(bool paused);
    event FlowOpened(bytes32 indexed flowId, bool sellToken0, uint256 amount, uint256 limitPriceWad, uint64 deadline);
    event FlowClosed(bytes32 indexed flowId, uint256 sold, uint256 bought, uint256 lossQuote);
    event OpenApproved(uint48 validUntil);

    constructor(
        IPoolManager manager,
        PoolKey memory key,
        address curator_,
        address clearinghouse_,
        IReferenceOracle referenceOracle,
        VennorTypes.Mandate memory policy,
        address bootstrapper_
    ) ERC20("Vennor Vault Share", "vVNR") {
        if (
            bootstrapper_ == address(0) || address(manager) == address(0) || curator_ == address(0) || clearinghouse_ == address(0)
                || address(referenceOracle) == address(0) || address(key.hooks) == address(0)
                || Currency.unwrap(key.currency0) == address(0)
                || Currency.unwrap(key.currency0) >= Currency.unwrap(key.currency1) || key.tickSpacing <= 0
                || key.fee > 1_000_000 || policy.depositClose <= block.timestamp || policy.expiry <= policy.depositClose
                || policy.oracleMaxAge == 0 || policy.minRebalanceInterval == 0 || policy.minWidth <= 0
                || policy.maxWidth < policy.minWidth || policy.maxCenterDeviation < 0 || policy.maxSpotDeviation < 0
                || policy.maxIdleBps > BPS || policy.maxBaseValueBps > BPS
                || policy.minBaseValueBps > policy.maxBaseValueBps || policy.maxActionCostBps > BPS
        ) {
            revert InvalidConfiguration();
        }
        _manager = manager;
        poolManager = address(manager);
        token0 = Currency.unwrap(key.currency0);
        token1 = Currency.unwrap(key.currency1);
        curator = curator_;
        clearinghouse = clearinghouse_;
        oracle = address(referenceOracle);
        bootstrapper = bootstrapper_;
        _key = key;
        _policy = policy;
        poolId = PoolId.unwrap(key.toId());
        policyHash = keccak256(abi.encode(policy));
        remainingBudgetQuote = policy.sessionBudgetQuote;
        _validateTicks(policy.initialLower, policy.initialUpper);
    }

    function poolKey() external view override returns (PoolKey memory) {
        return _key;
    }

    function mandate() external view override returns (VennorTypes.Mandate memory) {
        return _policy;
    }

    function position() external view override returns (VennorTypes.Position memory) {
        return _position;
    }

    function hookContext() external view override returns (VennorTypes.HookContext memory) {
        return _context;
    }

    function sessionReference() external view override returns (uint256, int24, uint64) {
        return (_referencePrice, _referenceTick, _referenceTime);
    }

    /// @notice Includes uncollected native-position fees and both idle assets.
    /// No oracle is required to express the entitlement in its two tokens.
    function totalAssets() public view override returns (uint256 amount0, uint256 amount1) {
        (amount0, amount1) = _idle();
        VennorTypes.Position memory p = _position;
        if (p.liquidity == 0) return (amount0, amount1);
        (uint160 sqrtPrice,,,) = StateLibrary.getSlot0(_manager, PoolId.wrap(poolId));
        uint160 lower = TickMath.getSqrtPriceAtTick(p.lower);
        uint160 upper = TickMath.getSqrtPriceAtTick(p.upper);
        if (sqrtPrice < upper) {
            amount0 += SqrtPriceMath.getAmount0Delta(sqrtPrice > lower ? sqrtPrice : lower, upper, p.liquidity, false);
        }
        if (sqrtPrice > lower) {
            amount1 += SqrtPriceMath.getAmount1Delta(lower, sqrtPrice < upper ? sqrtPrice : upper, p.liquidity, false);
        }
        (, uint256 last0, uint256 last1) =
            StateLibrary.getPositionInfo(_manager, PoolId.wrap(poolId), address(this), p.lower, p.upper, bytes32(0));
        (uint256 growth0, uint256 growth1) =
            StateLibrary.getFeeGrowthInside(_manager, PoolId.wrap(poolId), p.lower, p.upper);
        unchecked {
            amount0 += FullMath.mulDiv(growth0 - last0, p.liquidity, Q128);
            amount1 += FullMath.mulDiv(growth1 - last1, p.liquidity, Q128);
        }
    }

    /// @notice Bootstrapper seeds both assets and exactly 1e18 shares. Later
    /// setup subscriptions buy the existing token ratio, rounding payment up.
    function deposit(uint256 max0, uint256 max1, uint256 minShares, address receiver)
        external
        override
        nonReentrant
        returns (uint256 shares, uint256 used0, uint256 used1)
    {
        if (phase != VennorTypes.Phase.Setup || block.timestamp >= _policy.depositClose) {
            revert SubscriptionClosed();
        }
        _requireIdle();
        _requireSealed();
        if (receiver == address(0) || receiver == address(this) || max0 == 0 || max1 == 0) revert ZeroAmount();
        uint256 supply = totalSupply();
        if (supply == 0) {
            if (msg.sender != bootstrapper) revert Unauthorized();
            shares = WAD;
            used0 = max0;
            used1 = max1;
        } else {
            uint256 balance0 = IERC20(token0).balanceOf(address(this));
            uint256 balance1 = IERC20(token1).balanceOf(address(this));
            uint256 s0 = FullMath.mulDiv(max0, supply, balance0);
            uint256 s1 = FullMath.mulDiv(max1, supply, balance1);
            shares = s0 < s1 ? s0 : s1;
            used0 = FullMath.mulDivRoundingUp(shares, balance0, supply);
            used1 = FullMath.mulDivRoundingUp(shares, balance1, supply);
        }
        if (shares == 0 || shares < minShares) revert MinimumNotMet();
        _receiveExact(token0, msg.sender, used0);
        _receiveExact(token1, msg.sender, used1);
        _mint(receiver, shares);
        emit Subscribed(msg.sender, receiver, shares, used0, used1);
    }

    /// @notice Anyone may activate the immutable initial range at cohort close, while the
    /// curator's consent to open is live.
    function activate(uint128 minLiquidity) external override nonReentrant returns (uint128 liquidity) {
        _requireIdle();
        _requireSealed();
        if (phase != VennorTypes.Phase.Setup || totalSupply() == 0 || block.timestamp < _policy.depositClose) {
            revert InvalidState();
        }
        _requireManagementLive();
        if (block.timestamp > openConsentUntil) revert OpenNotApproved();
        _loadReference();
        uint256 beforeValue = _value(IERC20(token0).balanceOf(address(this)), IERC20(token1).balanceOf(address(this)));
        _mode = VennorTypes.Mode.Activate;
        _sessionId = keccak256(abi.encode(address(this), "ACTIVATE"));
        liquidity = abi.decode(_manager.unlock(abi.encode(minLiquidity)), (uint128));
        uint256 afterValue = _checkInventory();
        if (beforeValue > afterValue && beforeValue - afterValue > _policy.roundingToleranceQuote) {
            revert UnreconciledLoss();
        }
        phase = VennorTypes.Phase.Active;
        positionEpoch++;
        lastRebalanceAt = uint64(block.timestamp);
        _clearSession();
        emit Activated(liquidity, positionEpoch);
    }

    /// @notice The curator's consent to open at the pool's current price, until validUntil,
    /// at most MAX_OPEN_CONSENT from now. Callable again to extend it, or with 0 to revoke it.
    /// Refused after the mandate's expiry.
    function approveOpen(uint48 validUntil) external override {
        if (msg.sender != curator) revert Unauthorized();
        if (block.timestamp > _policy.expiry) revert MandateExpired();
        if (validUntil > block.timestamp + MAX_OPEN_CONSENT) revert InvalidState();
        openConsentUntil = validUntil;
        emit OpenApproved(validUntil);
    }

    /// @notice Whether this vault lets trading open now: Active, the curator's consent live,
    /// management not paused, the mandate not expired, and the reference passing the activation
    /// check. Stores nothing; an oracle read that reverts, or returns data read() cannot decode
    /// to, counts as false.
    function openable() external view override returns (bool) {
        if (
            phase != VennorTypes.Phase.Active || block.timestamp > openConsentUntil || managementPaused
                || block.timestamp > _policy.expiry
        ) return false;
        (bool ok, bytes memory data) = oracle.staticcall(abi.encodeCall(IReferenceOracle.read, ()));
        if (!ok || data.length < 96) return false;
        (uint256 price, int256 referenceTick, uint256 timestamp) = abi.decode(data, (uint256, int256, uint256));
        if (referenceTick != int24(referenceTick) || timestamp > type(uint64).max) return false;
        return _referenceValid(price, int24(referenceTick), uint64(timestamp));
    }

    function beginSession(bytes32 batchId, uint256 expectedEpoch) external override nonReentrant {
        _onlyClearinghouse();
        _requireIdle();
        if (phase != VennorTypes.Phase.Active || batchId == bytes32(0)) revert InvalidState();
        _requireManagementLive();
        if (expectedEpoch != positionEpoch) revert StaleEpoch();
        if (block.timestamp < uint256(lastRebalanceAt) + _policy.minRebalanceInterval) revert TooSoon();
        _loadReference();
        _mode = VennorTypes.Mode.Rebalance;
        _sessionId = batchId;
    }

    /// @dev Fees are explicitly collected first. The saved snapshot is the
    /// resulting exact wallet inventory after withdrawing the old position.
    function prepareRebalance() external override nonReentrant returns (uint256 before0, uint256 before1) {
        _onlyClearinghouse();
        if (_mode != VennorTypes.Mode.Rebalance || _prepared) revert InvalidState();
        if (_position.liquidity != 0) {
            _modify(_position.lower, _position.upper, 0);
            _modify(_position.lower, _position.upper, -int256(uint256(_position.liquidity)));
            _position.liquidity = 0;
        }
        if (flow.open) _sweep();
        before0 = _before0 = IERC20(token0).balanceOf(address(this));
        before1 = _before1 = IERC20(token1).balanceOf(address(this));
        _prepared = true;
    }

    function paySettlement(address to, uint256 amount0, uint256 amount1) external override nonReentrant {
        _onlyClearinghouse();
        if (_mode != VennorTypes.Mode.Rebalance || !_prepared || _installed) revert InvalidState();
        if (to == address(0) || to == address(this)) revert InvalidConfiguration();
        if (amount0 != 0) _sendExact(token0, to, amount0);
        if (amount1 != 0) _sendExact(token1, to, amount1);
    }

    function addPosition(int24 lower, int24 upper, uint128 minLiquidity)
        external
        override
        nonReentrant
        returns (uint128 liquidity)
    {
        _onlyClearinghouse();
        if (_mode != VennorTypes.Mode.Rebalance || !_prepared || _installed) revert InvalidState();
        liquidity = _install(lower, upper, minLiquidity);
        _installed = true;
    }

    function finishSession(
        uint256 costQuoteAtoms,
        uint256 priceWad,
        uint256 beforeValueQuoteAtoms,
        uint256 maxActionCostQuoteAtoms
    ) external override nonReentrant returns (uint256 chargedCost) {
        _onlyClearinghouse();
        if (
            _mode != VennorTypes.Mode.Rebalance || !_prepared || !_installed || priceWad != _referencePrice
                || beforeValueQuoteAtoms != _value(_before0, _before1)
        ) revert InvalidState();
        uint256 afterValue = _checkInventory();
        uint256 actualLoss = beforeValueQuoteAtoms > afterValue ? beforeValueQuoteAtoms - afterValue : 0;
        actualLoss += _flowLoss;
        costQuoteAtoms += _flowLoss;
        chargedCost = costQuoteAtoms > actualLoss ? costQuoteAtoms : actualLoss;
        if (
            chargedCost > maxActionCostQuoteAtoms || chargedCost > remainingBudgetQuote
                || chargedCost > FullMath.mulDiv(beforeValueQuoteAtoms, _policy.maxActionCostBps, BPS)
        ) revert CostLimitExceeded();
        if (actualLoss > costQuoteAtoms && actualLoss - costQuoteAtoms > _policy.roundingToleranceQuote) {
            revert UnreconciledLoss();
        }
        remainingBudgetQuote -= chargedCost;
        positionEpoch++;
        lastRebalanceAt = uint64(block.timestamp);
        bytes32 batchId = _sessionId;
        _clearSession();
        emit SessionFinished(batchId, chargedCost, remainingBudgetQuote, positionEpoch);
    }

    /// @notice Redeems caller-owned shares for each asset in kind. Neither a
    /// valid oracle nor curator cooperation is required, in any live phase.
    function exit(uint256 shares, address receiver, uint256 min0, uint256 min1)
        external
        override
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        _requireIdle();
        uint256 supply = totalSupply();
        if (shares == 0 || shares > balanceOf(msg.sender) || receiver == address(0) || receiver == address(this)) {
            revert ZeroAmount();
        }
        if (phase == VennorTypes.Phase.Closed) revert InvalidState();
        _mode = VennorTypes.Mode.Exit;
        _sessionId = keccak256(abi.encode(address(this), "EXIT", positionEpoch));
        if (_position.liquidity != 0 || flow.open) {
            (amount0, amount1) = abi.decode(_manager.unlock(abi.encode(shares, supply)), (uint256, uint256));
        } else {
            amount0 = FullMath.mulDiv(IERC20(token0).balanceOf(address(this)), shares, supply);
            amount1 = FullMath.mulDiv(IERC20(token1).balanceOf(address(this)), shares, supply);
        }
        if ((amount0 == 0 && amount1 == 0) || amount0 < min0 || amount1 < min1) revert MinimumNotMet();
        _burn(msg.sender, shares);
        if (_flowLoss != 0) _chargeFlowLoss();
        remainingBudgetQuote = FullMath.mulDiv(remainingBudgetQuote, supply - shares, supply);
        positionEpoch++;
        if (shares == supply) phase = VennorTypes.Phase.Closed;
        // Keep the exit mode set until token transfers finish. The ordinary
        // reentrancy guard also protects every vault lifecycle entry point.
        if (amount0 != 0) _sendExact(token0, receiver, amount0);
        if (amount1 != 0) _sendExact(token1, receiver, amount1);
        _clearSession();
        emit Redeemed(msg.sender, receiver, shares, amount0, amount1);
    }

    function sessionFlow() external view override returns (bytes32, uint256, uint256) {
        return (_sweptId, _sweptSold, _sweptBought);
    }

    /// @notice Escrows the sell leg as this vault's own ERC-6909 claims and
    /// rests it with the hook until the deadline, never past the mandate expiry.
    /// The range is kept; epoch, last rebalance time and budget are untouched.
    function openFlow(
        bytes32 flowId,
        uint256 expectedEpoch,
        bool sellToken0,
        uint256 amount,
        uint256 signedLimitWad,
        uint64 deadline
    ) external override nonReentrant returns (uint256 priceWad) {
        _onlyClearinghouse();
        _requireIdle();
        if (phase != VennorTypes.Phase.Active || flowId == bytes32(0) || amount == 0 || flow.open) {
            revert InvalidState();
        }
        _requireManagementLive();
        if (expectedEpoch != positionEpoch) revert StaleEpoch();
        if (block.timestamp < uint256(lastRebalanceAt) + _policy.minRebalanceInterval) revert TooSoon();
        _loadReference();
        priceWad = _referencePrice;
        uint256 limit = sellToken0 == (signedLimitWad > priceWad) ? signedLimitWad : priceWad;
        if (deadline > _policy.expiry) deadline = _policy.expiry;
        _mode = VennorTypes.Mode.Rebalance;
        _sessionId = flowId;
        _manager.unlock(abi.encode(sellToken0, amount));
        _flowBuyBase = _manager.balanceOf(address(this), uint160(sellToken0 ? token1 : token0));
        flow = Flow({
            open: true, sellToken0: sellToken0, deadline: deadline, sellStart: amount, priceWad: priceWad, id: flowId
        });
        _manager.approve(address(_key.hooks), uint160(sellToken0 ? token0 : token1), amount);
        IVennorHook(address(_key.hooks)).postOrder(sellToken0, limit, deadline);
        _checkInventory();
        (uint256 a0, uint256 a1) = totalAssets();
        if (sellToken0) _checkBase(a0 - amount, a1 + FullMath.mulDiv(amount, priceWad, WAD));
        else _checkBase(a0 + FullMath.mulDiv(amount, WAD, priceWad), a1 - amount);
        _clearSession();
        emit FlowOpened(flowId, sellToken0, amount, limit, deadline);
    }

    /// @notice Ends an open flow without a settlement: recalls every claim in this
    /// vault's own unlock and charges the flow loss to the budget. The curator may
    /// close at any time; anyone may once the flow's deadline has passed. No
    /// reference is read and the position is not touched.
    function closeFlow() external override nonReentrant {
        _requireIdle();
        if (!flow.open) revert InvalidState();
        if (msg.sender != curator && block.timestamp <= flow.deadline) revert Unauthorized();
        _mode = VennorTypes.Mode.Rebalance;
        _manager.unlock("");
        _chargeFlowLoss();
        if (_sweptSold != 0) positionEpoch++;
        _clearSession();
    }

    /// @notice Pausing also withdraws the hook's allowance, so an open flow stops
    /// filling at once. Unpausing does not restore it. The withdrawn amount is kept
    /// as the flow's unsold escrow.
    function setManagementPaused(bool paused) external override nonReentrant {
        if (msg.sender != curator) revert Unauthorized();
        managementPaused = paused;
        if (paused && flow.open) {
            uint160 id = uint160(flow.sellToken0 ? token0 : token1);
            _flowHeld += _manager.allowance(address(this), address(_key.hooks), id);
            _manager.approve(address(_key.hooks), id, 0);
        }
        emit ManagementPauseChanged(paused);
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        if (msg.sender != poolManager) revert Unauthorized();
        if (_mode == VennorTypes.Mode.Activate) {
            return abi.encode(_install(_policy.initialLower, _policy.initialUpper, abi.decode(data, (uint128))));
        }
        if (_mode == VennorTypes.Mode.Rebalance) {
            if (data.length == 0) {
                _sweep();
                return "";
            }
            (bool sellToken0, uint256 amount) = abi.decode(data, (bool, uint256));
            VennorTypes.Position memory p = _position;
            if (p.liquidity != 0) {
                _modify(p.lower, p.upper, 0);
                _modify(p.lower, p.upper, -int256(uint256(p.liquidity)));
            }
            Currency currency = sellToken0 ? _key.currency0 : _key.currency1;
            _settle(currency, -int128(uint128(amount)));
            _manager.mint(address(this), currency.toId(), amount);
            // The first flow buying a token seeds its claim slot with one atom, never redeemed,
            // so the first fill does not pay to create it. It sits below _flowBuyBase and is
            // neither bought nor counted. Skipped if the wallet holds none of that token.
            Currency buy = sellToken0 ? _key.currency1 : _key.currency0;
            if (
                _manager.balanceOf(address(this), buy.toId()) == 0
                    && IERC20(Currency.unwrap(buy)).balanceOf(address(this)) != 0
            ) {
                _settle(buy, -1);
                _manager.mint(address(this), buy.toId(), 1);
            }
            (uint160 spot,,,) = StateLibrary.getSlot0(_manager, PoolId.wrap(poolId));
            uint128 rest =
                _liquidityFor(spot, TickMath.getSqrtPriceAtTick(p.lower), TickMath.getSqrtPriceAtTick(p.upper));
            if (rest != 0) _modify(p.lower, p.upper, int256(uint256(rest)));
            _position.liquidity = rest;
            return "";
        }
        if (_mode != VennorTypes.Mode.Exit) revert InvalidState();
        (uint256 shares, uint256 supply) = abi.decode(data, (uint256, uint256));
        if (_position.liquidity != 0) _modify(_position.lower, _position.upper, 0);
        // An open flow closes first, so its claims are in the wallet before the pro rata split.
        if (flow.open) _sweep();
        uint256 idle0 = IERC20(token0).balanceOf(address(this));
        uint256 idle1 = IERC20(token1).balanceOf(address(this));
        uint128 removed = uint128(FullMath.mulDiv(_position.liquidity, shares, supply));
        if (removed != 0) {
            _modify(_position.lower, _position.upper, -int256(uint256(removed)));
            _position.liquidity -= removed;
        }
        uint256 amount0 = IERC20(token0).balanceOf(address(this)) - idle0 + FullMath.mulDiv(idle0, shares, supply);
        uint256 amount1 = IERC20(token1).balanceOf(address(this)) - idle1 + FullMath.mulDiv(idle1, shares, supply);
        return abi.encode(amount0, amount1);
    }

    function _install(int24 lower, int24 upper, uint128 minLiquidity) private returns (uint128 liquidity) {
        _validateTicks(lower, upper);
        int256 twiceCenterDistance = int256(lower) + int256(upper) - 2 * int256(_referenceTick);
        if (_abs(twiceCenterDistance) > uint256(int256(_policy.maxCenterDeviation)) * 2) revert InvalidRange();
        (uint160 sqrtPrice,,,) = StateLibrary.getSlot0(_manager, PoolId.wrap(poolId));
        liquidity = _liquidityFor(sqrtPrice, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper));
        if (liquidity == 0 || liquidity < minLiquidity) revert MinimumNotMet();
        _modify(lower, upper, int256(uint256(liquidity)));
        _position = VennorTypes.Position(lower, upper, liquidity);
    }

    function _modify(int24 lower, int24 upper, int256 delta) private {
        _context = VennorTypes.HookContext(true, _mode, _sessionId, lower, upper, delta, bytes32(0));
        (BalanceDelta changed,) =
            _manager.modifyLiquidity(_key, ModifyLiquidityParams(lower, upper, delta, bytes32(0)), "");
        delete _context;
        _settle(_key.currency0, changed.amount0());
        _settle(_key.currency1, changed.amount1());
    }

    function _settle(Currency currency, int128 amount) private {
        address token = Currency.unwrap(currency);
        if (amount < 0) {
            uint256 debt = uint256(-int256(amount));
            _manager.sync(currency);
            _sendExact(token, poolManager, debt);
            if (_manager.settle() != debt) revert UnsupportedTokenBehavior();
        } else if (amount > 0) {
            uint256 beforeBalance = IERC20(token).balanceOf(address(this));
            _manager.take(currency, address(this), uint128(amount));
            if (IERC20(token).balanceOf(address(this)) != beforeBalance + uint128(amount)) {
                revert UnsupportedTokenBehavior();
            }
        }
    }

    /// @dev The claims an open flow accounts for. Unsold is what the hook may still burn: its
    /// allowance, which only the hook's burns reduce, plus what a pause withdrew. Bought is the
    /// buy-side balance above what the vault held at open. Claims anyone else mints to this
    /// vault before the open, or on the sell side, are neither counted nor redeemed.
    function _flowClaims(bool sellToken0) private view returns (uint256 unsold, uint256 bought) {
        (address sellToken, address buyToken) = sellToken0 ? (token0, token1) : (token1, token0);
        unsold = _manager.allowance(address(this), address(_key.hooks), uint160(sellToken)) + _flowHeld;
        uint256 sellClaims = _manager.balanceOf(address(this), uint160(sellToken));
        if (unsold > sellClaims) unsold = sellClaims;
        bought = _manager.balanceOf(address(this), uint160(buyToken)) - _flowBuyBase;
        if (bought > MAX_REDEEM) bought = MAX_REDEEM;
    }

    function _idle() private view returns (uint256 amount0, uint256 amount1) {
        if (flow.open) {
            bool sellToken0 = flow.sellToken0;
            (uint256 unsold, uint256 bought) = _flowClaims(sellToken0);
            (amount0, amount1) = sellToken0 ? (unsold, bought) : (bought, unsold);
        }
        amount0 += IERC20(token0).balanceOf(address(this));
        amount1 += IERC20(token1).balanceOf(address(this));
    }

    function _redeem(Currency currency, uint256 amount) private {
        if (amount == 0) return;
        _manager.burn(address(this), currency.toId(), amount);
        _settle(currency, int128(uint128(amount)));
    }

    /// @dev Flow fills are measured from this vault's own allowance and claim balances
    /// and marked against the reference it loaded itself when the order opened. The
    /// valuation rounds as the hook's per-fill limit test does, so fills that
    /// passed it sum to a zero loss. Only the flow's own claims are redeemed.
    function _sweep() private {
        Flow memory f = flow;
        (uint256 unsold, uint256 bought) = _flowClaims(f.sellToken0);
        delete flow;
        (_flowHeld, _flowBuyBase) = (0, 0);
        _manager.approve(address(_key.hooks), uint160(f.sellToken0 ? token0 : token1), 0);
        IVennorHook(address(_key.hooks)).clearOrder();
        (uint256 redeem0, uint256 redeem1) = f.sellToken0 ? (unsold, bought) : (bought, unsold);
        _redeem(_key.currency0, redeem0);
        _redeem(_key.currency1, redeem1);
        uint256 sold = f.sellStart - unsold;
        uint256 valueSold = f.sellToken0 ? FullMath.mulDivRoundingUp(sold, f.priceWad, WAD) : sold;
        uint256 valueBought = f.sellToken0 ? bought : FullMath.mulDiv(bought, f.priceWad, WAD);
        uint256 loss = valueSold > valueBought ? valueSold - valueBought : 0;
        (_sweptId, _sweptSold, _sweptBought, _flowLoss) = (f.id, sold, bought, loss);
        emit FlowClosed(f.id, sold, bought, loss);
    }

    function _chargeFlowLoss() private {
        uint256 loss = _flowLoss;
        uint256 budget = remainingBudgetQuote;
        remainingBudgetQuote = loss < budget ? budget - loss : 0;
    }

    function _liquidityFor(uint160 price, uint160 lower, uint160 upper) private view returns (uint128) {
        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));
        uint256 liquidity;
        if (price <= lower) {
            liquidity = FullMath.mulDiv(balance0, FullMath.mulDiv(lower, upper, Q96), upper - lower);
        } else if (price >= upper) {
            liquidity = FullMath.mulDiv(balance1, Q96, upper - lower);
        } else {
            uint256 l0 = FullMath.mulDiv(balance0, FullMath.mulDiv(price, upper, Q96), upper - price);
            uint256 l1 = FullMath.mulDiv(balance1, Q96, price - lower);
            liquidity = l0 < l1 ? l0 : l1;
        }
        if (liquidity > uint256(uint128(type(int128).max))) revert LiquidityOverflow();
        return uint128(liquidity);
    }

    function _checkInventory() private view returns (uint256 totalValue) {
        (uint256 a0, uint256 a1) = totalAssets();
        totalValue = _checkBase(a0, a1);
        (uint256 idle0, uint256 idle1) = _idle();
        if (_value(idle0, idle1) > FullMath.mulDiv(totalValue, _policy.maxIdleBps, BPS)) {
            revert InventoryLimitExceeded();
        }
    }

    function _checkBase(uint256 a0, uint256 a1) private view returns (uint256 totalValue) {
        uint256 baseValue = FullMath.mulDiv(a0, _referencePrice, WAD);
        totalValue = baseValue + a1;
        if (
            totalValue == 0 || baseValue < FullMath.mulDivRoundingUp(totalValue, _policy.minBaseValueBps, BPS)
                || baseValue > FullMath.mulDiv(totalValue, _policy.maxBaseValueBps, BPS)
        ) revert InventoryLimitExceeded();
    }

    function _loadReference() private {
        (uint256 price, int24 referenceTick, uint64 timestamp) = IReferenceOracle(oracle).read();
        if (!_referenceValid(price, referenceTick, timestamp)) revert InvalidReference();
        _referencePrice = price;
        _referenceTick = referenceTick;
        _referenceTime = timestamp;
    }

    /// @dev The oracle's value is fresh, within maxSpotDeviation of spot, and coherent with its tick.
    function _referenceValid(uint256 price, int24 referenceTick, uint64 timestamp) private view returns (bool) {
        (uint160 sqrtPrice, int24 spot,,) = StateLibrary.getSlot0(_manager, PoolId.wrap(poolId));
        if (
            price == 0 || sqrtPrice == 0 || timestamp == 0 || timestamp > block.timestamp
                || block.timestamp - timestamp > _policy.oracleMaxAge || referenceTick < TickMath.MIN_TICK
                || referenceTick >= TickMath.MAX_TICK
                || _abs(int256(spot) - int256(referenceTick)) > uint256(int256(_policy.maxSpotDeviation))
        ) return false;
        return _coherentPrice(price, referenceTick);
    }

    /// @dev Tick bounds use the same atomic token ratio as priceWad. Rounding
    /// outward permits the integer representation at a boundary, but a tick
    /// whose lower price rounds to zero is outside the supported precision.
    function _coherentPrice(uint256 price, int24 referenceTick) private pure returns (bool) {
        uint160 lowerSqrt = TickMath.getSqrtPriceAtTick(referenceTick);
        uint160 upperSqrt = TickMath.getSqrtPriceAtTick(referenceTick + 1);
        uint256 lowerPrice = FullMath.mulDiv(lowerSqrt, uint256(lowerSqrt) * WAD, uint256(1) << 192);
        uint256 upperPrice = FullMath.mulDivRoundingUp(upperSqrt, uint256(upperSqrt) * WAD, uint256(1) << 192);
        return lowerPrice != 0 && price >= lowerPrice && price <= upperPrice;
    }

    function _validateTicks(int24 lower, int24 upper) private view {
        int256 width = int256(upper) - int256(lower);
        if (
            lower < TickMath.MIN_TICK || upper > TickMath.MAX_TICK || lower >= upper || lower % _key.tickSpacing != 0
                || upper % _key.tickSpacing != 0 || width < _policy.minWidth || width > _policy.maxWidth
        ) revert InvalidRange();
    }

    function _receiveExact(address token, address from, uint256 amount) private {
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        uint256 beforeSender = IERC20(token).balanceOf(from);
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (
            IERC20(token).balanceOf(address(this)) != beforeBalance + amount
                || IERC20(token).balanceOf(from) != beforeSender - amount
        ) revert UnsupportedTokenBehavior();
    }

    function _sendExact(address token, address to, uint256 amount) private {
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        uint256 beforeReceiver = IERC20(token).balanceOf(to);
        IERC20(token).safeTransfer(to, amount);
        if (
            IERC20(token).balanceOf(address(this)) != beforeBalance - amount
                || IERC20(token).balanceOf(to) != beforeReceiver + amount
        ) revert UnsupportedTokenBehavior();
    }

    function _value(uint256 a0, uint256 a1) private view returns (uint256) {
        return FullMath.mulDiv(a0, _referencePrice, WAD) + a1;
    }

    function _abs(int256 a) private pure returns (uint256) {
        return uint256(a < 0 ? -a : a);
    }

    function _onlyClearinghouse() private view {
        if (msg.sender != clearinghouse) revert Unauthorized();
    }

    function _requireIdle() private view {
        if (_mode != VennorTypes.Mode.None) revert InvalidState();
    }

    function _requireSealed() private view {
        if (
            !IVennorHook(address(_key.hooks)).isSealed()
                || !IVennorHook(address(_key.hooks)).registeredVault(address(this))
        ) revert HookNotSealed();
    }

    function _requireManagementLive() private view {
        if (managementPaused) revert ManagementPaused();
        if (block.timestamp > _policy.expiry) revert MandateExpired();
    }

    function _clearSession() private {
        _mode = VennorTypes.Mode.None;
        _sessionId = bytes32(0);
        _prepared = false;
        _installed = false;
        _before0 = 0;
        _before1 = 0;
        _referencePrice = 0;
        _referenceTick = 0;
        _referenceTime = 0;
        if (_sweptId != bytes32(0)) (_sweptId, _sweptSold, _sweptBought, _flowLoss) = (bytes32(0), 0, 0, 0);
    }
}
