// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// External: OpenZeppelin
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// External: Uniswap
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

// Internal
import {VennorTypes} from "./VennorTypes.sol";
import {IStrategyVault, IVennorHook} from "./interfaces/IStrategyVault.sol";
import {CrossingMath} from "./CrossingMath.sol";

/// @title PairClearinghouse
/// @notice Reference two-vault settlement. Solvers provide residual inventory;
/// they never receive arbitrary-call privileges or vault token approvals.
contract PairClearinghouse is IUnlockCallback, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    //*//////////////////////////////////////////////////////////////////////////
    //                              STATE VARIABLES
    //////////////////////////////////////////////////////////////////////////*//

    bytes32 public constant INTENT_TYPEHASH = keccak256(
        "Intent(address vault,bytes32 poolId,bytes32 policyHash,uint256 positionEpoch,uint256 nonce,uint64 validAfter,uint64 deadline,int24 lower,int24 upper,bool sellToken0,uint256 sellAmount,uint256 minBuyAmount,uint128 minLiquidity,uint256 maxActionCostQuote,uint256 maxExplicitFeeQuote,uint256 minPriceWad,uint256 maxPriceWad)"
    );
    /// @notice The same members under a second type name: a signature over it is the
    /// curator's consent to rest the leg against public swaps. An Intent signature never is.
    bytes32 public constant FLOW_INTENT_TYPEHASH = keccak256(
        "FlowIntent(address vault,bytes32 poolId,bytes32 policyHash,uint256 positionEpoch,uint256 nonce,uint64 validAfter,uint64 deadline,int24 lower,int24 upper,bool sellToken0,uint256 sellAmount,uint256 minBuyAmount,uint128 minLiquidity,uint256 maxActionCostQuote,uint256 maxExplicitFeeQuote,uint256 minPriceWad,uint256 maxPriceWad)"
    );
    IPoolManager public immutable poolManager;
    address public immutable bootstrapper;
    address public vaultA;
    address public vaultB;
    mapping(address _vault => mapping(uint256 _nonce => bool used_)) public nonceUsed;
    bytes32 private activeBatch;

    //*//////////////////////////////////////////////////////////////////////////
    //                                   ERRORS
    //////////////////////////////////////////////////////////////////////////*//

    error Unauthorized();
    error InvalidPair();
    error InvalidIntent();
    error InvalidSignature();
    error IntentNotLive();
    error NonceAlreadyUsed();
    error ReferenceMismatch();
    error PriceOutsideIntent();
    error InvalidFill();
    error MinimumOutput();
    error ExcessFee();
    error UnsupportedTokenBehavior();
    error FlowActive();

    //*//////////////////////////////////////////////////////////////////////////
    //                                   EVENTS
    //////////////////////////////////////////////////////////////////////////*//

    event PairRegistered(address indexed vaultA, address indexed vaultB);
    event NonceCancelled(address indexed vault, uint256 indexed nonce);
    event SingleSettled(bytes32 indexed batchId, address indexed vault, address indexed solver, uint256 priceWad);
    event BatchSettled(bytes32 indexed batchId, address indexed solver, uint256 priceWad,
        uint256 matched0, uint256 matched1, bool crossingEnabled);
    event FlowOpened(bytes32 indexed flowId, address indexed vault, uint256 nonce, uint256 priceWad);
    event FlowSettled(bytes32 indexed batchId, address indexed vault, uint256 flowSell, uint256 flowBuy);
    event VaultSettled(bytes32 indexed batchId, address indexed vault, uint256 nonce,
        uint256 sold, uint256 matchedSell, uint256 matchedBuy, uint256 residualSell,
        uint256 residualBuy, uint256 explicitFeeQuote, uint256 chargedCostQuote,
        uint256 before0, uint256 before1, uint256 after0, uint256 after1, uint128 liquidity);

    //*//////////////////////////////////////////////////////////////////////////
    //                                CONSTRUCTOR
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Binds settlements to one pool manager and assigns one-time vault registration.
    /// @param _manager Uniswap v4 manager that executes settlement callbacks.
    /// @param _bootstrapper Account authorized to register the vault pair.
    constructor(IPoolManager _manager, address _bootstrapper) EIP712("VennorClearinghouse", "1") {
        if (address(_manager) == address(0) || _bootstrapper == address(0)) revert InvalidPair();
        poolManager = _manager;
        bootstrapper = _bootstrapper;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                   REGISTRATION AND INTENT AUTHORIZATION
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Bootstrap configuration is one-time, before the fixed cohort is
    /// funded. There is no subsequent owner, token approval, or recovery route.
    /// @param _a Registered vault designated as leg A in execute.
    /// @param _b Distinct peer vault, used as leg B in execute.
    function registerPair(address _a, address _b) external {
        if (msg.sender != bootstrapper) revert Unauthorized();
        if (vaultA != address(0) || _a == _b || _a == address(0) || _b == address(0)) revert InvalidPair();
        IStrategyVault va = IStrategyVault(_a);
        IStrategyVault vb = IStrategyVault(_b);
        if (va.clearinghouse() != address(this) || vb.clearinghouse() != address(this)
            || va.poolManager() != address(poolManager) || vb.poolManager() != address(poolManager)
            || va.poolId() != vb.poolId() || va.oracle() != vb.oracle()
            || va.token0() != vb.token0() || va.token1() != vb.token1()) revert InvalidPair();
        address hook = address(va.poolKey().hooks);
        if (!IVennorHook(hook).isSealed() || !IVennorHook(hook).registeredVault(_a)
            || !IVennorHook(hook).registeredVault(_b)) revert InvalidPair();
        vaultA = _a;
        vaultB = _b;
        emit PairRegistered(_a, _b);
    }

    /// @notice Computes the EIP-712 digest a curator signs to authorize settlement.
    /// @param _intent Rebalance terms bound to this chain and clearinghouse by the signing domain.
    /// @return digest_ Digest accepted by execute and executeSingle.
    function hashIntent(VennorTypes.Intent memory _intent) public view returns (bytes32 digest_) {
        // All fields are static ABI types; encoding the struct is identical to
        // encoding its fields after the typehash in the EIP-712 struct hash.
        return _hashTypedDataV4(keccak256(abi.encode(INTENT_TYPEHASH, _intent)));
    }

    /// @notice The flow id: the EIP-712 digest of the intent under the FlowIntent type name.
    /// @param _intent Rebalance terms to authorize for resting against pool swaps.
    /// @return digest_ Digest accepted by openFlow and used to identify that flow at settlement.
    function hashFlowIntent(VennorTypes.Intent memory _intent) public view returns (bytes32 digest_) {
        return _hashTypedDataV4(keccak256(abi.encode(FLOW_INTENT_TYPEHASH, _intent)));
    }

    /// @notice Lets the curator mark a vault nonce as spent for new intents.
    /// @dev An already-open flow has spent its nonce and resumes by flow ID.
    /// @param _vault Registered vault whose curator is calling.
    /// @param _nonce Nonce to mark as spent for this vault.
    function cancelNonce(address _vault, uint256 _nonce) external nonReentrant {
        if ((_vault != vaultA && _vault != vaultB) || msg.sender != IStrategyVault(_vault).curator()) {
            revert Unauthorized();
        }
        nonceUsed[_vault][_nonce] = true;
        emit NonceCancelled(_vault, _nonce);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                          SETTLEMENT ENTRY POINTS
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Settles both registered vaults in one batch, optionally crossing their opposing sell orders.
    /// @param _a Settlement terms for vault A.
    /// @param _b Settlement terms for vault B.
    /// @param _signatureA Vault A curator's signature over the Intent digest.
    /// @param _signatureB Vault B curator's signature over the Intent digest.
    /// @param _plan Solver's crossing choice, residual buy amounts and token1 fees.
    /// @return batchId_ Hash binding the callback data, solver and signing domain for both vaults.
    function execute(VennorTypes.Intent calldata _a, VennorTypes.Intent calldata _b, bytes calldata _signatureA,
        bytes calldata _signatureB, VennorTypes.FillPlan calldata _plan) external nonReentrant returns (bytes32 batchId_)
    {
        if (vaultA == address(0) || _a.vault != vaultA || _b.vault != vaultB) revert InvalidPair();
        _admit(_a, _signatureA, _plan.feeAQuote);
        _admit(_b, _signatureB, _plan.feeBQuote);
        bytes memory data = abi.encode(VennorTypes.ExecutionKind.Pair, _domainSeparatorV4(), _a, _b, _plan, msg.sender);
        batchId_ = keccak256(data);
        IStrategyVault(_a.vault).beginSession(batchId_, _a.positionEpoch);
        IStrategyVault(_b.vault).beginSession(batchId_, _b.positionEpoch);
        _unlock(data, batchId_);
    }

    /// @notice Rests the signed sell leg against public swap flow. Needs the curator's
    /// FlowIntent signature and spends the nonce. execute or executeSingle later settle
    /// the same intent by its flow id, with the curator's Intent signature over it.
    /// @param _intent Rebalance terms identifying the vault, sell leg, price bounds and validity window.
    /// @param _signature Vault curator's signature over the FlowIntent digest.
    /// @return flowId_ FlowIntent digest recorded for subsequent settlement.
    function openFlow(VennorTypes.Intent calldata _intent, bytes calldata _signature)
        external nonReentrant returns (bytes32 flowId_)
    {
        if (vaultA == address(0) || (_intent.vault != vaultA && _intent.vault != vaultB)) revert InvalidPair();
        flowId_ = hashFlowIntent(_intent);
        _validate(_intent, flowId_, _signature, 0, false);
        if (_openFlowId(_intent.vault) != bytes32(0)) revert FlowActive();
        nonceUsed[_intent.vault][_intent.nonce] = true;
        uint256 signedLimit = _intent.sellToken0
            ? FullMath.mulDivRoundingUp(_intent.minBuyAmount, CrossingMath.WAD, _intent.sellAmount)
            : _intent.minBuyAmount == 0
                ? type(uint256).max
                : FullMath.mulDiv(_intent.sellAmount, CrossingMath.WAD, _intent.minBuyAmount);
        uint256 price = IStrategyVault(_intent.vault).openFlow(
            flowId_, _intent.positionEpoch, _intent.sellToken0, _intent.sellAmount, signedLimit, _intent.deadline);
        _checkPrice(_intent, price);
        _checkSignedAfterOpening(_intent);
        emit FlowOpened(flowId_, _intent.vault, _intent.nonce, price);
    }

    /// @dev On a pair whose reference is the hook, a FlowIntent must start after the second trading
    /// opened, so one refused before the opening, or valid from it, cannot rest at the frozen creation
    /// price. It does not prove when the signature was made: until a swap moves spot, the signed band
    /// is the only tie to the outside market.
    function _checkSignedAfterOpening(VennorTypes.Intent calldata _intent) private view {
        IStrategyVault vault = IStrategyVault(_intent.vault);
        address hook = vault.oracle();
        if (hook == address(vault.poolKey().hooks) && _intent.validAfter <= IVennorHook(hook).openedAt()) {
            revert IVennorHook.PoolNotOpen();
        }
    }

    /// @notice Settles one registered vault and has the caller fill its remaining sell amount.
    /// @param _intent Settlement terms for the participating vault.
    /// @param _signature Vault curator's signature over the Intent digest.
    /// @param _plan Solver's residual buy amount and explicit token1 fee.
    /// @return batchId_ Hash binding the callback data, solver and signing domain for this vault.
    function executeSingle(VennorTypes.Intent calldata _intent, bytes calldata _signature, VennorTypes.SingleFillPlan calldata _plan)
        external nonReentrant returns (bytes32 batchId_)
    {
        if (vaultA == address(0) || (_intent.vault != vaultA && _intent.vault != vaultB)) revert InvalidPair();
        _admit(_intent, _signature, _plan.feeQuote);
        bytes memory data = abi.encode(VennorTypes.ExecutionKind.Single, _domainSeparatorV4(), _intent, _plan, msg.sender);
        batchId_ = keccak256(data);
        IStrategyVault(_intent.vault).beginSession(batchId_, _intent.positionEpoch);
        _unlock(data, batchId_);
    }

    function _unlock(bytes memory _data, bytes32 _batchId) private {
        activeBatch = _batchId;
        poolManager.unlock(_data);
        if (activeBatch != bytes32(0)) revert Unauthorized();
    }

    /// @dev While the vault has an open flow, only the intent that opened it may settle: its
    /// FlowIntent digest must be the flow id, and the signature must be the curator's over the
    /// plain Intent digest of the same struct. The nonce, spent at open, is not checked again.
    /// With no flow open, today's checks run and the nonce is spent.
    function _admit(VennorTypes.Intent calldata _intent, bytes calldata _signature, uint256 _feeQuote) private {
        bytes32 flowId = _openFlowId(_intent.vault);
        bool resume = flowId != bytes32(0);
        if (resume && flowId != hashFlowIntent(_intent)) revert FlowActive();
        _validate(_intent, hashIntent(_intent), _signature, _feeQuote, resume);
        if (!resume) nonceUsed[_intent.vault][_intent.nonce] = true;
    }

    function _openFlowId(address _vault) private view returns (bytes32 flowId_) {
        (bool open,,,,, bytes32 id) = IStrategyVault(_vault).flow();
        return open ? id : bytes32(0);
    }

    function _validate(VennorTypes.Intent calldata _intent, bytes32 _digest, bytes calldata _signature, uint256 _feeQuote, bool _resume)
        private view
    {
        IStrategyVault vault = IStrategyVault(_intent.vault);
        if (_intent.poolId != vault.poolId() || _intent.policyHash != vault.policyHash()
            || _intent.lower >= _intent.upper || _intent.minPriceWad == 0
            || _intent.maxPriceWad < _intent.minPriceWad) revert InvalidIntent();
        if (block.timestamp < _intent.validAfter || block.timestamp > _intent.deadline
            || _intent.deadline < _intent.validAfter) revert IntentNotLive();
        if (!_resume && nonceUsed[_intent.vault][_intent.nonce]) revert NonceAlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(vault.curator(), _digest, _signature)) revert InvalidSignature();
        if (_feeQuote > _intent.maxExplicitFeeQuote) revert ExcessFee();
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                           POOL MANAGER CALLBACK
    //////////////////////////////////////////////////////////////////////////*//

    /// @inheritdoc IUnlockCallback
    /// @dev The pool manager must return the exact payload of the active batch. Each callback is consumed once.
    /// @param _data Encoded settlement mode, domain separator, intent data, fill plan and solver.
    /// @return callbackData_ Empty bytes on successful settlement.
    function unlockCallback(bytes calldata _data) external returns (bytes memory callbackData_) {
        bytes32 batchId = activeBatch;
        if (msg.sender != address(poolManager) || batchId == bytes32(0) || keccak256(_data) != batchId) {
            revert Unauthorized();
        }
        // Consume the exact, mode-bound callback before any vault or token interaction.
        activeBatch = bytes32(0);
        if (abi.decode(_data, (VennorTypes.ExecutionKind)) == VennorTypes.ExecutionKind.Single) {
            (,, VennorTypes.Intent memory intent, VennorTypes.SingleFillPlan memory plan, address solver) =
                abi.decode(_data, (VennorTypes.ExecutionKind, bytes32, VennorTypes.Intent, VennorTypes.SingleFillPlan, address));
            (uint256 price,,) = IStrategyVault(intent.vault).sessionReference();
            _checkPrice(intent, price);
            VennorTypes.Outcome memory outcome;
            (outcome.before0, outcome.before1) = IStrategyVault(intent.vault).prepareRebalance();
            _creditFlow(intent, outcome, batchId);
            _fill(intent, outcome, plan.residualBuy, plan.feeQuote, price, solver);
            _addPosition(intent, outcome);
            _finish(intent, outcome, price, plan.feeQuote, batchId);
            emit SingleSettled(batchId, intent.vault, solver, price);
        } else {
            _settlePair(_data, batchId);
        }
        return "";
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                             SETTLEMENT HELPERS
    //////////////////////////////////////////////////////////////////////////*//

    function _checkPrice(VennorTypes.Intent memory _intent, uint256 _price) private pure {
        if (_price < _intent.minPriceWad || _price > _intent.maxPriceWad) revert PriceOutsideIntent();
    }

    function _addPosition(VennorTypes.Intent memory _intent, VennorTypes.Outcome memory _outcome) private {
        _outcome.liquidity = IStrategyVault(_intent.vault).addPosition(_intent.lower, _intent.upper, _intent.minLiquidity);
    }

    function _settlePair(bytes calldata _data, bytes32 _batchId) private {
        (,, VennorTypes.Intent memory a, VennorTypes.Intent memory b, VennorTypes.FillPlan memory plan, address solver) =
            abi.decode(_data, (VennorTypes.ExecutionKind, bytes32, VennorTypes.Intent, VennorTypes.Intent, VennorTypes.FillPlan, address));
        (uint256 price, int24 tick, uint64 updatedAt) = IStrategyVault(a.vault).sessionReference();
        (uint256 otherPrice, int24 otherTick, uint64 otherTime) = IStrategyVault(b.vault).sessionReference();
        if (price != otherPrice || tick != otherTick || updatedAt != otherTime) revert ReferenceMismatch();
        _checkPrice(a, price);
        _checkPrice(b, price);

        VennorTypes.Outcome memory oa;
        VennorTypes.Outcome memory ob;
        (oa.before0, oa.before1) = IStrategyVault(a.vault).prepareRebalance();
        (ob.before0, ob.before1) = IStrategyVault(b.vault).prepareRebalance();
        _creditFlow(a, oa, _batchId);
        _creditFlow(b, ob, _batchId);
        uint256 matched0;
        uint256 matched1;
        if (plan.enableCross && a.sellToken0 != b.sellToken0) {
            uint256 leftA = a.sellAmount - oa.flowSell;
            uint256 leftB = b.sellAmount - ob.flowSell;
            (matched0, matched1) = CrossingMath.cross(
                a.sellToken0 ? leftA : leftB, a.sellToken0 ? leftB : leftA, price);
            oa.matchedSell = a.sellToken0 ? matched0 : matched1;
            oa.matchedBuy = a.sellToken0 ? matched1 : matched0;
            ob.matchedSell = oa.matchedBuy;
            ob.matchedBuy = oa.matchedSell;
            _pay(IStrategyVault(a.vault), b.vault, a.sellToken0, oa.matchedSell);
            _pay(IStrategyVault(b.vault), a.vault, b.sellToken0, ob.matchedSell);
        }
        _fill(a, oa, plan.residualBuyA, plan.feeAQuote, price, solver);
        _fill(b, ob, plan.residualBuyB, plan.feeBQuote, price, solver);
        _addPosition(a, oa);
        _addPosition(b, ob);
        _finish(a, oa, price, plan.feeAQuote, _batchId);
        _finish(b, ob, price, plan.feeBQuote, _batchId);
        emit BatchSettled(_batchId, solver, price, matched0, matched1, plan.enableCross);
    }

    function _fill(VennorTypes.Intent memory _intent, VennorTypes.Outcome memory _outcome, uint256 _quote,
        uint256 _feeQuote, uint256 _price, address _solver) private
    {
        IStrategyVault vault = IStrategyVault(_intent.vault);
        uint256 unmatched = _intent.sellAmount - _outcome.matchedSell;
        _outcome.residualSell = unmatched - _outcome.flowSell;
        // The quote prices the whole unmatched part of the leg. When flow sold some of it the
        // solver pays only for what is left; then unmatched >= flowSell > 0. With no flow the
        // quote is used untouched.
        uint256 residualBuy = _outcome.flowSell == 0
            ? _quote
            : FullMath.mulDivRoundingUp(_quote, _outcome.residualSell, unmatched);
        _outcome.residualBuy = residualBuy;
        // Exact-input residual fills; a zero residual may not be disguised as
        // an output gift. Any tiny remainder is still explicitly priced.
        if ((_outcome.residualSell == 0) != (residualBuy == 0)) revert InvalidFill();
        if (_outcome.flowBuy + _outcome.matchedBuy + residualBuy < _intent.minBuyAmount) revert MinimumOutput();
        // What flow earned stays with the vault: the rest of the leg meets its own pro rata
        // share of the minimum. The rule also applies when only claims of the bought token
        // arrived, since donated sell claims can hide what flow sold.
        if ((_outcome.flowSell != 0 || _outcome.flowBuy != 0) && _outcome.matchedBuy + residualBuy
            < FullMath.mulDivRoundingUp(_intent.minBuyAmount, _intent.sellAmount - _outcome.flowSell, _intent.sellAmount)
        ) revert MinimumOutput();
        if (residualBuy != 0) {
            IERC20 buyToken = IERC20(_intent.sellToken0 ? vault.token1() : vault.token0());
            uint256 previous = buyToken.balanceOf(_intent.vault);
            buyToken.safeTransferFrom(_solver, _intent.vault, residualBuy);
            if (buyToken.balanceOf(_intent.vault) != previous + residualBuy) revert UnsupportedTokenBehavior();
            _pay(vault, _solver, _intent.sellToken0, _outcome.residualSell);
        }
        if (_feeQuote != 0) vault.paySettlement(_solver, 0, _feeQuote);
        _outcome.costQuote = _legCost(_intent.sellToken0, _outcome.matchedSell, _outcome.matchedBuy, _price)
            + _legCost(_intent.sellToken0, _outcome.residualSell, residualBuy, _price) + _feeQuote;
    }

    /// @dev Credits only the order this exact intent opened; the amounts are the
    /// vault's own measurement of its claim balances.
    function _creditFlow(VennorTypes.Intent memory _intent, VennorTypes.Outcome memory _outcome, bytes32 _batchId) private {
        (bytes32 flowId, uint256 sold, uint256 bought) = IStrategyVault(_intent.vault).sessionFlow();
        if (flowId == bytes32(0) || flowId != hashFlowIntent(_intent)) return;
        (_outcome.flowSell, _outcome.flowBuy) = (sold, bought);
        emit FlowSettled(_batchId, _intent.vault, sold, bought);
    }

    function _legCost(bool _sell0, uint256 _sold, uint256 _bought, uint256 _price)
        private pure returns (uint256 costQuote_)
    {
        uint256 valueSold = _sell0 ? CrossingMath.valueCeil(_sold, _price) : _sold;
        uint256 valueBought = _sell0 ? _bought : CrossingMath.valueFloor(_bought, _price);
        return valueSold > valueBought ? valueSold - valueBought : 0;
    }

    function _pay(IStrategyVault _vault, address _to, bool _token0, uint256 _amount) private {
        if (_amount == 0) return;
        _vault.paySettlement(_to, _token0 ? _amount : 0, _token0 ? 0 : _amount);
    }

    function _finish(VennorTypes.Intent memory _intent, VennorTypes.Outcome memory _outcome, uint256 _price,
        uint256 _explicitFee, bytes32 _batchId) private
    {
        IStrategyVault vault = IStrategyVault(_intent.vault);
        uint256 beforeValue = CrossingMath.valueFloor(_outcome.before0, _price) + _outcome.before1;
        uint256 charged = vault.finishSession(_outcome.costQuote, _price, beforeValue, _intent.maxActionCostQuote);
        (uint256 after0, uint256 after1) = vault.totalAssets();
        emit VaultSettled(_batchId, _intent.vault, _intent.nonce, _intent.sellAmount - _outcome.flowSell,
            _outcome.matchedSell, _outcome.matchedBuy, _outcome.residualSell, _outcome.residualBuy,
            _explicitFee, charged, _outcome.before0, _outcome.before1, after0, after1, _outcome.liquidity);
    }
}
