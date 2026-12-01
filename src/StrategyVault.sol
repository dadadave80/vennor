// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// External: Uniswap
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

// Internal
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault, IVennorHook} from "./interfaces/IStrategyVault.sol";
import {IReferenceOracle} from "./interfaces/IReferenceOracle.sol";

/// @title StrategyVault
/// @notice Fixed-cohort, two-asset shares with one native v4 position per vault.
/// @dev This is deliberately not ERC-4626. Management authority cannot change
/// the mandate, withdraw shareholder assets, or block an in-kind exit.
contract StrategyVault is ERC20, ReentrancyGuard, IUnlockCallback, IStrategyVault {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;
    using BalanceDeltaLibrary for BalanceDelta;

    //*//////////////////////////////////////////////////////////////////////////
    //                              STATE VARIABLES
    //////////////////////////////////////////////////////////////////////////*//

    uint256 private constant WAD = 1e18;
    uint256 private constant BPS = 10_000;
    uint256 private constant Q96 = 1 << 96;
    uint256 private constant Q128 = 1 << 128;
    /// @dev The most one PoolManager burn or take accepts (its amounts are int128).
    uint256 private constant MAX_REDEEM = uint256(uint128(type(int128).max));
    /// @notice The longest window a curator's consent to open may run from the time it is given.
    uint256 public constant MAX_OPEN_CONSENT = 1 hours;

    /// @inheritdoc IStrategyVault
    address public immutable override token0;
    /// @inheritdoc IStrategyVault
    address public immutable override token1;
    /// @inheritdoc IStrategyVault
    address public immutable override curator;
    /// @inheritdoc IStrategyVault
    address public immutable override clearinghouse;
    /// @inheritdoc IStrategyVault
    address public immutable override poolManager;
    /// @inheritdoc IStrategyVault
    address public immutable override oracle;
    /// @notice Account allowed to seed the first shares before subscriptions close.
    address public immutable bootstrapper;
    /// @inheritdoc IStrategyVault
    bytes32 public immutable override poolId;
    /// @inheritdoc IStrategyVault
    bytes32 public immutable override policyHash;
    IPoolManager private immutable manager;

    PoolKey private key;
    VennorTypes.Mandate private policy;
    VennorTypes.Position private currentPosition;
    VennorTypes.HookContext private context;
    VennorTypes.Mode private mode;
    bytes32 private sessionId;
    bool private prepared;
    bool private installed;
    uint256 private before0;
    uint256 private before1;
    uint256 private referencePrice;
    int24 private sessionReferenceTick;
    uint64 private referenceTime;

    /// @inheritdoc IStrategyVault
    VennorTypes.Phase public override phase;
    /// @inheritdoc IStrategyVault
    uint256 public override positionEpoch;
    /// @inheritdoc IStrategyVault
    uint256 public override remainingBudgetQuote;
    /// @inheritdoc IStrategyVault
    bool public override managementPaused;
    /// @notice Unix time of activation or the last completed rebalance, used to enforce the minimum interval.
    uint64 public lastRebalanceAt;
    /// @inheritdoc IStrategyVault
    uint48 public override openConsentUntil;

    /// @inheritdoc IStrategyVault
    VennorTypes.Flow public override flow;
    bytes32 private sweptId;
    uint256 private sweptSold;
    uint256 private sweptBought;
    uint256 private flowLoss;
    /// @dev The hook's unspent allowance that a pause withdrew while the flow was open.
    uint256 private flowHeld;
    /// @dev Claims of the flow's buy token this vault already held when the flow opened.
    uint256 private flowBuyBase;

    //*//////////////////////////////////////////////////////////////////////////
    //                                   ERRORS
    //////////////////////////////////////////////////////////////////////////*//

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

    //*//////////////////////////////////////////////////////////////////////////
    //                                   EVENTS
    //////////////////////////////////////////////////////////////////////////*//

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

    //*//////////////////////////////////////////////////////////////////////////
    //                                CONSTRUCTOR
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Binds the vault to its pool, curator, clearinghouse and mandate during deployment.
    /// @param _poolManager PoolManager for the pair.
    /// @param _poolKey Pool that holds this vault's native position.
    /// @param _curator Manager authorized to sign strategy instructions.
    /// @param _clearinghouse Contract authorized to coordinate rebalances and open flows.
    /// @param _referenceOracle Source of price, tick and observation time.
    /// @param _mandate Fixed strategy and cost limits for the lifetime of the vault.
    /// @param _bootstrapper Account permitted to make the initial deposit.
    constructor(
        IPoolManager _poolManager,
        PoolKey memory _poolKey,
        address _curator,
        address _clearinghouse,
        IReferenceOracle _referenceOracle,
        VennorTypes.Mandate memory _mandate,
        address _bootstrapper
    ) ERC20("Vennor Vault Share", "vVNR") {
        if (
            _bootstrapper == address(0) || address(_poolManager) == address(0) || _curator == address(0) || _clearinghouse == address(0)
                || address(_referenceOracle) == address(0) || address(_poolKey.hooks) == address(0)
                || Currency.unwrap(_poolKey.currency0) == address(0)
                || Currency.unwrap(_poolKey.currency0) >= Currency.unwrap(_poolKey.currency1) || _poolKey.tickSpacing <= 0
                || _poolKey.fee > 1_000_000 || _mandate.depositClose <= block.timestamp || _mandate.expiry <= _mandate.depositClose
                || _mandate.oracleMaxAge == 0 || _mandate.minRebalanceInterval == 0 || _mandate.minWidth <= 0
                || _mandate.maxWidth < _mandate.minWidth || _mandate.maxCenterDeviation < 0 || _mandate.maxSpotDeviation < 0
                || _mandate.maxIdleBps > BPS || _mandate.maxBaseValueBps > BPS
                || _mandate.minBaseValueBps > _mandate.maxBaseValueBps || _mandate.maxActionCostBps > BPS
        ) {
            revert InvalidConfiguration();
        }
        manager = _poolManager;
        poolManager = address(_poolManager);
        token0 = Currency.unwrap(_poolKey.currency0);
        token1 = Currency.unwrap(_poolKey.currency1);
        curator = _curator;
        clearinghouse = _clearinghouse;
        oracle = address(_referenceOracle);
        bootstrapper = _bootstrapper;
        key = _poolKey;
        policy = _mandate;
        poolId = PoolId.unwrap(_poolKey.toId());
        policyHash = keccak256(abi.encode(_mandate));
        remainingBudgetQuote = _mandate.sessionBudgetQuote;
        _validateTicks(_mandate.initialLower, _mandate.initialUpper);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                VAULT VIEWS
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function poolKey() external view override returns (PoolKey memory poolKey_) {
        return key;
    }

    /// @inheritdoc IStrategyVault
    function mandate() external view override returns (VennorTypes.Mandate memory mandate_) {
        return policy;
    }

    /// @inheritdoc IStrategyVault
    function position() external view override returns (VennorTypes.Position memory position_) {
        return currentPosition;
    }

    /// @inheritdoc IStrategyVault
    function hookContext() external view override returns (VennorTypes.HookContext memory hookContext_) {
        return context;
    }

    /// @inheritdoc IStrategyVault
    function sessionReference() external view override returns (uint256 priceWad_, int24 referenceTick_, uint64 updatedAt_) {
        return (referencePrice, sessionReferenceTick, referenceTime);
    }

    /// @inheritdoc IStrategyVault
    function totalAssets() public view override returns (uint256 amount0_, uint256 amount1_) {
        (amount0_, amount1_) = _idle();
        VennorTypes.Position memory p = currentPosition;
        if (p.liquidity == 0) return (amount0_, amount1_);
        (uint160 sqrtPrice,,,) = StateLibrary.getSlot0(manager, PoolId.wrap(poolId));
        uint160 lower = TickMath.getSqrtPriceAtTick(p.lower);
        uint160 upper = TickMath.getSqrtPriceAtTick(p.upper);
        if (sqrtPrice < upper) {
            amount0_ += SqrtPriceMath.getAmount0Delta(sqrtPrice > lower ? sqrtPrice : lower, upper, p.liquidity, false);
        }
        if (sqrtPrice > lower) {
            amount1_ += SqrtPriceMath.getAmount1Delta(lower, sqrtPrice < upper ? sqrtPrice : upper, p.liquidity, false);
        }
        (, uint256 last0, uint256 last1) =
            StateLibrary.getPositionInfo(manager, PoolId.wrap(poolId), address(this), p.lower, p.upper, bytes32(0));
        (uint256 growth0, uint256 growth1) =
            StateLibrary.getFeeGrowthInside(manager, PoolId.wrap(poolId), p.lower, p.upper);
        unchecked {
            amount0_ += FullMath.mulDiv(growth0 - last0, p.liquidity, Q128);
            amount1_ += FullMath.mulDiv(growth1 - last1, p.liquidity, Q128);
        }
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                        SUBSCRIPTION AND ACTIVATION
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function deposit(uint256 _max0, uint256 _max1, uint256 _minShares, address _receiver)
        external
        override
        nonReentrant
        returns (uint256 shares_, uint256 used0_, uint256 used1_)
    {
        if (phase != VennorTypes.Phase.Setup || block.timestamp >= policy.depositClose) {
            revert SubscriptionClosed();
        }
        _requireIdle();
        _requireSealed();
        if (_receiver == address(0) || _receiver == address(this) || _max0 == 0 || _max1 == 0) revert ZeroAmount();
        uint256 supply = totalSupply();
        if (supply == 0) {
            if (msg.sender != bootstrapper) revert Unauthorized();
            shares_ = WAD;
            used0_ = _max0;
            used1_ = _max1;
        } else {
            uint256 balance0 = IERC20(token0).balanceOf(address(this));
            uint256 balance1 = IERC20(token1).balanceOf(address(this));
            uint256 s0 = FullMath.mulDiv(_max0, supply, balance0);
            uint256 s1 = FullMath.mulDiv(_max1, supply, balance1);
            shares_ = s0 < s1 ? s0 : s1;
            used0_ = FullMath.mulDivRoundingUp(shares_, balance0, supply);
            used1_ = FullMath.mulDivRoundingUp(shares_, balance1, supply);
        }
        if (shares_ == 0 || shares_ < _minShares) revert MinimumNotMet();
        _receiveExact(token0, msg.sender, used0_);
        _receiveExact(token1, msg.sender, used1_);
        _mint(_receiver, shares_);
        emit Subscribed(msg.sender, _receiver, shares_, used0_, used1_);
    }

    /// @inheritdoc IStrategyVault
    function activate(uint128 _minLiquidity) external override nonReentrant returns (uint128 liquidity_) {
        _requireIdle();
        _requireSealed();
        if (phase != VennorTypes.Phase.Setup || totalSupply() == 0 || block.timestamp < policy.depositClose) {
            revert InvalidState();
        }
        _requireManagementLive();
        if (block.timestamp > openConsentUntil) revert OpenNotApproved();
        _loadReference();
        uint256 beforeValue = _value(IERC20(token0).balanceOf(address(this)), IERC20(token1).balanceOf(address(this)));
        mode = VennorTypes.Mode.Activate;
        sessionId = keccak256(abi.encode(address(this), "ACTIVATE"));
        liquidity_ = abi.decode(manager.unlock(abi.encode(_minLiquidity)), (uint128));
        uint256 afterValue = _checkInventory();
        if (beforeValue > afterValue && beforeValue - afterValue > policy.roundingToleranceQuote) {
            revert UnreconciledLoss();
        }
        phase = VennorTypes.Phase.Active;
        positionEpoch++;
        lastRebalanceAt = uint64(block.timestamp);
        _clearSession();
        emit Activated(liquidity_, positionEpoch);
    }

    /// @inheritdoc IStrategyVault
    function approveOpen(uint48 _validUntil) external override {
        if (msg.sender != curator) revert Unauthorized();
        if (block.timestamp > policy.expiry) revert MandateExpired();
        if (_validUntil > block.timestamp + MAX_OPEN_CONSENT) revert InvalidState();
        openConsentUntil = _validUntil;
        emit OpenApproved(_validUntil);
    }

    /// @inheritdoc IStrategyVault
    function openable() external view override returns (bool openable_) {
        if (
            phase != VennorTypes.Phase.Active || block.timestamp > openConsentUntil || managementPaused
                || block.timestamp > policy.expiry
        ) return false;
        (bool ok, bytes memory data) = oracle.staticcall(abi.encodeCall(IReferenceOracle.read, ()));
        if (!ok || data.length < 96) return false;
        (uint256 price, int256 referenceTick, uint256 timestamp) = abi.decode(data, (uint256, int256, uint256));
        if (referenceTick != int24(referenceTick) || timestamp > type(uint64).max) return false;
        return _referenceValid(price, int24(referenceTick), uint64(timestamp));
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                             REBALANCE SESSIONS
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function beginSession(bytes32 _batchId, uint256 _expectedEpoch) external override nonReentrant {
        _onlyClearinghouse();
        _requireIdle();
        if (phase != VennorTypes.Phase.Active || _batchId == bytes32(0)) revert InvalidState();
        _requireManagementLive();
        if (_expectedEpoch != positionEpoch) revert StaleEpoch();
        if (block.timestamp < uint256(lastRebalanceAt) + policy.minRebalanceInterval) revert TooSoon();
        _loadReference();
        mode = VennorTypes.Mode.Rebalance;
        sessionId = _batchId;
    }

    /// @inheritdoc IStrategyVault
    function prepareRebalance() external override nonReentrant returns (uint256 before0_, uint256 before1_) {
        _onlyClearinghouse();
        if (mode != VennorTypes.Mode.Rebalance || prepared) revert InvalidState();
        if (currentPosition.liquidity != 0) {
            _modify(currentPosition.lower, currentPosition.upper, 0);
            _modify(currentPosition.lower, currentPosition.upper, -int256(uint256(currentPosition.liquidity)));
            currentPosition.liquidity = 0;
        }
        if (flow.open) _sweep();
        before0_ = before0 = IERC20(token0).balanceOf(address(this));
        before1_ = before1 = IERC20(token1).balanceOf(address(this));
        prepared = true;
    }

    /// @inheritdoc IStrategyVault
    function paySettlement(address _to, uint256 _amount0, uint256 _amount1) external override nonReentrant {
        _onlyClearinghouse();
        if (mode != VennorTypes.Mode.Rebalance || !prepared || installed) revert InvalidState();
        if (_to == address(0) || _to == address(this)) revert InvalidConfiguration();
        if (_amount0 != 0) _sendExact(token0, _to, _amount0);
        if (_amount1 != 0) _sendExact(token1, _to, _amount1);
    }

    /// @inheritdoc IStrategyVault
    function addPosition(int24 _lower, int24 _upper, uint128 _minLiquidity)
        external
        override
        nonReentrant
        returns (uint128 liquidity_)
    {
        _onlyClearinghouse();
        if (mode != VennorTypes.Mode.Rebalance || !prepared || installed) revert InvalidState();
        liquidity_ = _install(_lower, _upper, _minLiquidity);
        installed = true;
    }

    /// @inheritdoc IStrategyVault
    function finishSession(
        uint256 _costQuoteAtoms,
        uint256 _priceWad,
        uint256 _beforeValueQuoteAtoms,
        uint256 _maxActionCostQuoteAtoms
    ) external override nonReentrant returns (uint256 chargedCost_) {
        _onlyClearinghouse();
        if (
            mode != VennorTypes.Mode.Rebalance || !prepared || !installed || _priceWad != referencePrice
                || _beforeValueQuoteAtoms != _value(before0, before1)
        ) revert InvalidState();
        uint256 afterValue = _checkInventory();
        uint256 actualLoss = _beforeValueQuoteAtoms > afterValue ? _beforeValueQuoteAtoms - afterValue : 0;
        actualLoss += flowLoss;
        _costQuoteAtoms += flowLoss;
        chargedCost_ = _costQuoteAtoms > actualLoss ? _costQuoteAtoms : actualLoss;
        if (
            chargedCost_ > _maxActionCostQuoteAtoms || chargedCost_ > remainingBudgetQuote
                || chargedCost_ > FullMath.mulDiv(_beforeValueQuoteAtoms, policy.maxActionCostBps, BPS)
        ) revert CostLimitExceeded();
        if (actualLoss > _costQuoteAtoms && actualLoss - _costQuoteAtoms > policy.roundingToleranceQuote) {
            revert UnreconciledLoss();
        }
        remainingBudgetQuote -= chargedCost_;
        positionEpoch++;
        lastRebalanceAt = uint64(block.timestamp);
        bytes32 batchId = sessionId;
        _clearSession();
        emit SessionFinished(batchId, chargedCost_, remainingBudgetQuote, positionEpoch);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                REDEMPTIONS
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function exit(uint256 _shares, address _receiver, uint256 _min0, uint256 _min1)
        external
        override
        nonReentrant
        returns (uint256 amount0_, uint256 amount1_)
    {
        _requireIdle();
        uint256 supply = totalSupply();
        if (_shares == 0 || _shares > balanceOf(msg.sender) || _receiver == address(0) || _receiver == address(this)) {
            revert ZeroAmount();
        }
        if (phase == VennorTypes.Phase.Closed) revert InvalidState();
        mode = VennorTypes.Mode.Exit;
        sessionId = keccak256(abi.encode(address(this), "EXIT", positionEpoch));
        if (currentPosition.liquidity != 0 || flow.open) {
            (amount0_, amount1_) = abi.decode(manager.unlock(abi.encode(_shares, supply)), (uint256, uint256));
        } else {
            amount0_ = FullMath.mulDiv(IERC20(token0).balanceOf(address(this)), _shares, supply);
            amount1_ = FullMath.mulDiv(IERC20(token1).balanceOf(address(this)), _shares, supply);
        }
        if ((amount0_ == 0 && amount1_ == 0) || amount0_ < _min0 || amount1_ < _min1) revert MinimumNotMet();
        _burn(msg.sender, _shares);
        if (flowLoss != 0) _chargeFlowLoss();
        remainingBudgetQuote = FullMath.mulDiv(remainingBudgetQuote, supply - _shares, supply);
        positionEpoch++;
        if (_shares == supply) phase = VennorTypes.Phase.Closed;
        // Keep the exit mode set until token transfers finish. The ordinary
        // reentrancy guard also protects every vault lifecycle entry point.
        if (amount0_ != 0) _sendExact(token0, _receiver, amount0_);
        if (amount1_ != 0) _sendExact(token1, _receiver, amount1_);
        _clearSession();
        emit Redeemed(msg.sender, _receiver, _shares, amount0_, amount1_);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                                 VAULT FLOW
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function sessionFlow() external view override returns (bytes32 flowId_, uint256 sold_, uint256 bought_) {
        return (sweptId, sweptSold, sweptBought);
    }

    /// @inheritdoc IStrategyVault
    function openFlow(
        bytes32 _flowId,
        uint256 _expectedEpoch,
        bool _sellToken0,
        uint256 _amount,
        uint256 _signedLimitWad,
        uint64 _deadline
    ) external override nonReentrant returns (uint256 priceWad_) {
        _onlyClearinghouse();
        _requireIdle();
        if (phase != VennorTypes.Phase.Active || _flowId == bytes32(0) || _amount == 0 || flow.open) {
            revert InvalidState();
        }
        _requireManagementLive();
        if (_expectedEpoch != positionEpoch) revert StaleEpoch();
        if (block.timestamp < uint256(lastRebalanceAt) + policy.minRebalanceInterval) revert TooSoon();
        _loadReference();
        priceWad_ = referencePrice;
        uint256 limit = _sellToken0 == (_signedLimitWad > priceWad_) ? _signedLimitWad : priceWad_;
        if (_deadline > policy.expiry) _deadline = policy.expiry;
        mode = VennorTypes.Mode.Rebalance;
        sessionId = _flowId;
        manager.unlock(abi.encode(_sellToken0, _amount));
        flowBuyBase = manager.balanceOf(address(this), uint160(_sellToken0 ? token1 : token0));
        flow = VennorTypes.Flow({
            open: true, sellToken0: _sellToken0, deadline: _deadline, sellStart: _amount, priceWad: priceWad_, id: _flowId
        });
        manager.approve(address(key.hooks), uint160(_sellToken0 ? token0 : token1), _amount);
        IVennorHook(address(key.hooks)).postOrder(_sellToken0, limit, _deadline);
        _checkInventory();
        (uint256 a0, uint256 a1) = totalAssets();
        if (_sellToken0) _checkBase(a0 - _amount, a1 + FullMath.mulDiv(_amount, priceWad_, WAD));
        else _checkBase(a0 + FullMath.mulDiv(_amount, WAD, priceWad_), a1 - _amount);
        _clearSession();
        emit FlowOpened(_flowId, _sellToken0, _amount, limit, _deadline);
    }

    /// @inheritdoc IStrategyVault
    function closeFlow() external override nonReentrant {
        _requireIdle();
        if (!flow.open) revert InvalidState();
        if (msg.sender != curator && block.timestamp <= flow.deadline) revert Unauthorized();
        mode = VennorTypes.Mode.Rebalance;
        manager.unlock("");
        _chargeFlowLoss();
        if (sweptSold != 0) positionEpoch++;
        _clearSession();
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                             MANAGEMENT CONTROL
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IStrategyVault
    function setManagementPaused(bool _paused) external override nonReentrant {
        if (msg.sender != curator) revert Unauthorized();
        managementPaused = _paused;
        if (_paused && flow.open) {
            uint160 id = uint160(flow.sellToken0 ? token0 : token1);
            flowHeld += manager.allowance(address(this), address(key.hooks), id);
            manager.approve(address(key.hooks), id, 0);
        }
        emit ManagementPauseChanged(_paused);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                           POOL MANAGER CALLBACK
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Executes the pending activation, flow operation or redemption inside the PoolManager unlock.
    /// @param _data Encoded operation arguments, or empty bytes to sweep an open flow.
    /// @return callbackData_ Encoded liquidity on activation, token amounts on exit, or empty bytes for a flow.
    function unlockCallback(bytes calldata _data) external override returns (bytes memory callbackData_) {
        if (msg.sender != poolManager) revert Unauthorized();
        if (mode == VennorTypes.Mode.Activate) {
            return abi.encode(_install(policy.initialLower, policy.initialUpper, abi.decode(_data, (uint128))));
        }
        if (mode == VennorTypes.Mode.Rebalance) {
            if (_data.length == 0) {
                _sweep();
                return "";
            }
            (bool sellToken0, uint256 amount) = abi.decode(_data, (bool, uint256));
            VennorTypes.Position memory p = currentPosition;
            if (p.liquidity != 0) {
                _modify(p.lower, p.upper, 0);
                _modify(p.lower, p.upper, -int256(uint256(p.liquidity)));
            }
            Currency currency = sellToken0 ? key.currency0 : key.currency1;
            _settle(currency, -int128(uint128(amount)));
            manager.mint(address(this), currency.toId(), amount);
            // The first flow buying a token seeds its claim slot with one atom, never redeemed,
            // so the first fill does not pay to create it. It sits below flowBuyBase and is
            // neither bought nor counted. Skipped if the wallet holds none of that token.
            Currency buy = sellToken0 ? key.currency1 : key.currency0;
            if (
                manager.balanceOf(address(this), buy.toId()) == 0
                    && IERC20(Currency.unwrap(buy)).balanceOf(address(this)) != 0
            ) {
                _settle(buy, -1);
                manager.mint(address(this), buy.toId(), 1);
            }
            (uint160 spot,,,) = StateLibrary.getSlot0(manager, PoolId.wrap(poolId));
            uint128 rest =
                _liquidityFor(spot, TickMath.getSqrtPriceAtTick(p.lower), TickMath.getSqrtPriceAtTick(p.upper));
            if (rest != 0) _modify(p.lower, p.upper, int256(uint256(rest)));
            currentPosition.liquidity = rest;
            return "";
        }
        if (mode != VennorTypes.Mode.Exit) revert InvalidState();
        (uint256 shares, uint256 supply) = abi.decode(_data, (uint256, uint256));
        if (currentPosition.liquidity != 0) _modify(currentPosition.lower, currentPosition.upper, 0);
        // An open flow closes first, so its claims are in the wallet before the pro rata split.
        if (flow.open) _sweep();
        uint256 idle0 = IERC20(token0).balanceOf(address(this));
        uint256 idle1 = IERC20(token1).balanceOf(address(this));
        uint128 removed = uint128(FullMath.mulDiv(currentPosition.liquidity, shares, supply));
        if (removed != 0) {
            _modify(currentPosition.lower, currentPosition.upper, -int256(uint256(removed)));
            currentPosition.liquidity -= removed;
        }
        uint256 amount0 = IERC20(token0).balanceOf(address(this)) - idle0 + FullMath.mulDiv(idle0, shares, supply);
        uint256 amount1 = IERC20(token1).balanceOf(address(this)) - idle1 + FullMath.mulDiv(idle1, shares, supply);
        return abi.encode(amount0, amount1);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                      POSITION AND SETTLEMENT HELPERS
    //////////////////////////////////////////////////////////////////////////*//

    function _install(int24 _lower, int24 _upper, uint128 _minLiquidity) private returns (uint128 liquidity_) {
        _validateTicks(_lower, _upper);
        int256 twiceCenterDistance = int256(_lower) + int256(_upper) - 2 * int256(sessionReferenceTick);
        if (_abs(twiceCenterDistance) > uint256(int256(policy.maxCenterDeviation)) * 2) revert InvalidRange();
        (uint160 sqrtPrice,,,) = StateLibrary.getSlot0(manager, PoolId.wrap(poolId));
        liquidity_ = _liquidityFor(sqrtPrice, TickMath.getSqrtPriceAtTick(_lower), TickMath.getSqrtPriceAtTick(_upper));
        if (liquidity_ == 0 || liquidity_ < _minLiquidity) revert MinimumNotMet();
        _modify(_lower, _upper, int256(uint256(liquidity_)));
        currentPosition = VennorTypes.Position(_lower, _upper, liquidity_);
    }

    function _modify(int24 _lower, int24 _upper, int256 _delta) private {
        context = VennorTypes.HookContext(true, mode, sessionId, _lower, _upper, _delta, bytes32(0));
        (BalanceDelta changed,) =
            manager.modifyLiquidity(key, ModifyLiquidityParams(_lower, _upper, _delta, bytes32(0)), "");
        delete context;
        _settle(key.currency0, changed.amount0());
        _settle(key.currency1, changed.amount1());
    }

    function _settle(Currency _currency, int128 _amount) private {
        address token = Currency.unwrap(_currency);
        if (_amount < 0) {
            uint256 debt = uint256(-int256(_amount));
            manager.sync(_currency);
            _sendExact(token, poolManager, debt);
            if (manager.settle() != debt) revert UnsupportedTokenBehavior();
        } else if (_amount > 0) {
            uint256 beforeBalance = IERC20(token).balanceOf(address(this));
            manager.take(_currency, address(this), uint128(_amount));
            if (IERC20(token).balanceOf(address(this)) != beforeBalance + uint128(_amount)) {
                revert UnsupportedTokenBehavior();
            }
        }
    }

    /// @dev The claims an open flow accounts for. Unsold is what the hook may still burn: its
    /// allowance, which only the hook's burns reduce, plus what a pause withdrew. Bought is the
    /// buy-side balance above what the vault held at open. Claims anyone else mints to this
    /// vault before the open, or on the sell side, are neither counted nor redeemed.
    function _flowClaims(bool _sellToken0) private view returns (uint256 unsold_, uint256 bought_) {
        (address sellToken, address buyToken) = _sellToken0 ? (token0, token1) : (token1, token0);
        unsold_ = manager.allowance(address(this), address(key.hooks), uint160(sellToken)) + flowHeld;
        uint256 sellClaims = manager.balanceOf(address(this), uint160(sellToken));
        if (unsold_ > sellClaims) unsold_ = sellClaims;
        bought_ = manager.balanceOf(address(this), uint160(buyToken)) - flowBuyBase;
        if (bought_ > MAX_REDEEM) bought_ = MAX_REDEEM;
    }

    function _idle() private view returns (uint256 amount0_, uint256 amount1_) {
        if (flow.open) {
            bool sellToken0 = flow.sellToken0;
            (uint256 unsold, uint256 bought) = _flowClaims(sellToken0);
            (amount0_, amount1_) = sellToken0 ? (unsold, bought) : (bought, unsold);
        }
        amount0_ += IERC20(token0).balanceOf(address(this));
        amount1_ += IERC20(token1).balanceOf(address(this));
    }

    function _redeem(Currency _currency, uint256 _amount) private {
        if (_amount == 0) return;
        manager.burn(address(this), _currency.toId(), _amount);
        _settle(_currency, int128(uint128(_amount)));
    }

    /// @dev Flow fills are measured from this vault's own allowance and claim balances
    /// and marked against the reference it loaded itself when the order opened. The
    /// valuation rounds as the hook's per-fill limit test does, so fills that
    /// passed it sum to a zero loss. Only the flow's own claims are redeemed.
    function _sweep() private {
        VennorTypes.Flow memory f = flow;
        (uint256 unsold, uint256 bought) = _flowClaims(f.sellToken0);
        delete flow;
        (flowHeld, flowBuyBase) = (0, 0);
        manager.approve(address(key.hooks), uint160(f.sellToken0 ? token0 : token1), 0);
        IVennorHook(address(key.hooks)).clearOrder();
        (uint256 redeem0, uint256 redeem1) = f.sellToken0 ? (unsold, bought) : (bought, unsold);
        _redeem(key.currency0, redeem0);
        _redeem(key.currency1, redeem1);
        uint256 sold = f.sellStart - unsold;
        uint256 valueSold = f.sellToken0 ? FullMath.mulDivRoundingUp(sold, f.priceWad, WAD) : sold;
        uint256 valueBought = f.sellToken0 ? bought : FullMath.mulDiv(bought, f.priceWad, WAD);
        uint256 loss = valueSold > valueBought ? valueSold - valueBought : 0;
        (sweptId, sweptSold, sweptBought, flowLoss) = (f.id, sold, bought, loss);
        emit FlowClosed(f.id, sold, bought, loss);
    }

    function _chargeFlowLoss() private {
        uint256 loss = flowLoss;
        uint256 budget = remainingBudgetQuote;
        remainingBudgetQuote = loss < budget ? budget - loss : 0;
    }

    function _liquidityFor(uint160 _price, uint160 _lower, uint160 _upper) private view returns (uint128 liquidity_) {
        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));
        uint256 liquidity;
        if (_price <= _lower) {
            liquidity = FullMath.mulDiv(balance0, FullMath.mulDiv(_lower, _upper, Q96), _upper - _lower);
        } else if (_price >= _upper) {
            liquidity = FullMath.mulDiv(balance1, Q96, _upper - _lower);
        } else {
            uint256 l0 = FullMath.mulDiv(balance0, FullMath.mulDiv(_price, _upper, Q96), _upper - _price);
            uint256 l1 = FullMath.mulDiv(balance1, Q96, _price - _lower);
            liquidity = l0 < l1 ? l0 : l1;
        }
        if (liquidity > uint256(uint128(type(int128).max))) revert LiquidityOverflow();
        return uint128(liquidity);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                       MANDATE CHECKS AND ACCOUNTING
    //////////////////////////////////////////////////////////////////////////*//

    function _checkInventory() private view returns (uint256 totalValue_) {
        (uint256 a0, uint256 a1) = totalAssets();
        totalValue_ = _checkBase(a0, a1);
        (uint256 idle0, uint256 idle1) = _idle();
        if (_value(idle0, idle1) > FullMath.mulDiv(totalValue_, policy.maxIdleBps, BPS)) {
            revert InventoryLimitExceeded();
        }
    }

    function _checkBase(uint256 _a0, uint256 _a1) private view returns (uint256 totalValue_) {
        uint256 baseValue = FullMath.mulDiv(_a0, referencePrice, WAD);
        totalValue_ = baseValue + _a1;
        if (
            totalValue_ == 0 || baseValue < FullMath.mulDivRoundingUp(totalValue_, policy.minBaseValueBps, BPS)
                || baseValue > FullMath.mulDiv(totalValue_, policy.maxBaseValueBps, BPS)
        ) revert InventoryLimitExceeded();
    }

    function _loadReference() private {
        (uint256 price, int24 referenceTick, uint64 timestamp) = IReferenceOracle(oracle).read();
        if (!_referenceValid(price, referenceTick, timestamp)) revert InvalidReference();
        referencePrice = price;
        sessionReferenceTick = referenceTick;
        referenceTime = timestamp;
    }

    /// @dev The oracle's value is fresh, within maxSpotDeviation of spot, and coherent with its tick.
    function _referenceValid(uint256 _price, int24 _oracleTick, uint64 _timestamp) private view returns (bool valid_) {
        (uint160 sqrtPrice, int24 spot,,) = StateLibrary.getSlot0(manager, PoolId.wrap(poolId));
        if (
            _price == 0 || sqrtPrice == 0 || _timestamp == 0 || _timestamp > block.timestamp
                || block.timestamp - _timestamp > policy.oracleMaxAge || _oracleTick < TickMath.MIN_TICK
                || _oracleTick >= TickMath.MAX_TICK
                || _abs(int256(spot) - int256(_oracleTick)) > uint256(int256(policy.maxSpotDeviation))
        ) return false;
        return _coherentPrice(_price, _oracleTick);
    }

    /// @dev Tick bounds use the same atomic token ratio as priceWad. Rounding
    /// outward permits the integer representation at a boundary, but a tick
    /// whose lower price rounds to zero is outside the supported precision.
    function _coherentPrice(uint256 _price, int24 _oracleTick) private pure returns (bool coherent_) {
        uint160 lowerSqrt = TickMath.getSqrtPriceAtTick(_oracleTick);
        uint160 upperSqrt = TickMath.getSqrtPriceAtTick(_oracleTick + 1);
        uint256 lowerPrice = FullMath.mulDiv(lowerSqrt, uint256(lowerSqrt) * WAD, uint256(1) << 192);
        uint256 upperPrice = FullMath.mulDivRoundingUp(upperSqrt, uint256(upperSqrt) * WAD, uint256(1) << 192);
        return lowerPrice != 0 && _price >= lowerPrice && _price <= upperPrice;
    }

    function _validateTicks(int24 _lower, int24 _upper) private view {
        int256 width = int256(_upper) - int256(_lower);
        if (
            _lower < TickMath.MIN_TICK || _upper > TickMath.MAX_TICK || _lower >= _upper || _lower % key.tickSpacing != 0
                || _upper % key.tickSpacing != 0 || width < policy.minWidth || width > policy.maxWidth
        ) revert InvalidRange();
    }

    function _receiveExact(address _token, address _from, uint256 _amount) private {
        uint256 beforeBalance = IERC20(_token).balanceOf(address(this));
        uint256 beforeSender = IERC20(_token).balanceOf(_from);
        IERC20(_token).safeTransferFrom(_from, address(this), _amount);
        if (
            IERC20(_token).balanceOf(address(this)) != beforeBalance + _amount
                || IERC20(_token).balanceOf(_from) != beforeSender - _amount
        ) revert UnsupportedTokenBehavior();
    }

    function _sendExact(address _token, address _to, uint256 _amount) private {
        uint256 beforeBalance = IERC20(_token).balanceOf(address(this));
        uint256 beforeReceiver = IERC20(_token).balanceOf(_to);
        IERC20(_token).safeTransfer(_to, _amount);
        if (
            IERC20(_token).balanceOf(address(this)) != beforeBalance - _amount
                || IERC20(_token).balanceOf(_to) != beforeReceiver + _amount
        ) revert UnsupportedTokenBehavior();
    }

    function _value(uint256 _a0, uint256 _a1) private view returns (uint256 valueQuote_) {
        return FullMath.mulDiv(_a0, referencePrice, WAD) + _a1;
    }

    function _abs(int256 _a) private pure returns (uint256 magnitude_) {
        return uint256(_a < 0 ? -_a : _a);
    }

    function _onlyClearinghouse() private view {
        if (msg.sender != clearinghouse) revert Unauthorized();
    }

    function _requireIdle() private view {
        if (mode != VennorTypes.Mode.None) revert InvalidState();
    }

    function _requireSealed() private view {
        if (
            !IVennorHook(address(key.hooks)).isSealed()
                || !IVennorHook(address(key.hooks)).registeredVault(address(this))
        ) revert HookNotSealed();
    }

    function _requireManagementLive() private view {
        if (managementPaused) revert ManagementPaused();
        if (block.timestamp > policy.expiry) revert MandateExpired();
    }

    function _clearSession() private {
        mode = VennorTypes.Mode.None;
        sessionId = bytes32(0);
        prepared = false;
        installed = false;
        before0 = 0;
        before1 = 0;
        referencePrice = 0;
        sessionReferenceTick = 0;
        referenceTime = 0;
        if (sweptId != bytes32(0)) (sweptId, sweptSold, sweptBought, flowLoss) = (bytes32(0), 0, 0, 0);
    }
}
