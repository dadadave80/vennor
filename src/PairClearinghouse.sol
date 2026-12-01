// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IStrategyVault, IVennorHook} from "./interfaces/IStrategyVault.sol";
import {CrossingMath} from "./CrossingMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

/// @notice Reference two-vault settlement. Solvers provide residual inventory;
/// they never receive arbitrary-call privileges or vault token approvals.
contract PairClearinghouse is IUnlockCallback, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Intent {
        address vault;
        bytes32 poolId;
        bytes32 policyHash;
        uint256 positionEpoch;
        uint256 nonce;
        uint64 validAfter;
        uint64 deadline;
        int24 lower;
        int24 upper;
        bool sellToken0;
        uint256 sellAmount;
        uint256 minBuyAmount;
        uint128 minLiquidity;
        uint256 maxActionCostQuote;
        uint256 maxExplicitFeeQuote;
        uint256 minPriceWad;
        uint256 maxPriceWad;
    }

    struct FillPlan {
        bool enableCross;
        uint256 residualBuyA;
        uint256 residualBuyB;
        uint256 feeAQuote;
        uint256 feeBQuote;
    }

    struct SingleFillPlan {
        uint256 residualBuy;
        uint256 feeQuote;
    }

    enum ExecutionKind { Pair, Single }

    struct Outcome {
        uint256 before0;
        uint256 before1;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
        uint256 costQuote;
        uint128 liquidity;
        uint256 flowSell;
        uint256 flowBuy;
    }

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
    mapping(address vault => mapping(uint256 nonce => bool used)) public nonceUsed;
    bytes32 private activeBatch;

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

    constructor(IPoolManager manager, address bootstrapper_) EIP712("VennorClearinghouse", "1") {
        if (address(manager) == address(0) || bootstrapper_ == address(0)) revert InvalidPair();
        poolManager = manager;
        bootstrapper = bootstrapper_;
    }

    /// @notice Bootstrap configuration is one-time, before the fixed cohort is
    /// funded. There is no subsequent owner, token approval, or recovery route.
    function registerPair(address a, address b) external {
        if (msg.sender != bootstrapper) revert Unauthorized();
        if (vaultA != address(0) || a == b || a == address(0) || b == address(0)) revert InvalidPair();
        IStrategyVault va = IStrategyVault(a);
        IStrategyVault vb = IStrategyVault(b);
        if (va.clearinghouse() != address(this) || vb.clearinghouse() != address(this)
            || va.poolManager() != address(poolManager) || vb.poolManager() != address(poolManager)
            || va.poolId() != vb.poolId() || va.oracle() != vb.oracle()
            || va.token0() != vb.token0() || va.token1() != vb.token1()) revert InvalidPair();
        address hook = address(va.poolKey().hooks);
        if (!IVennorHook(hook).isSealed() || !IVennorHook(hook).registeredVault(a)
            || !IVennorHook(hook).registeredVault(b)) revert InvalidPair();
        vaultA = a;
        vaultB = b;
        emit PairRegistered(a, b);
    }

    function hashIntent(Intent memory intent) public view returns (bytes32) {
        // All fields are static ABI types; encoding the struct is identical to
        // encoding its fields after the typehash in the EIP-712 struct hash.
        return _hashTypedDataV4(keccak256(abi.encode(INTENT_TYPEHASH, intent)));
    }

    /// @notice The flow id: the EIP-712 digest of the intent under the FlowIntent type name.
    function hashFlowIntent(Intent memory intent) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(FLOW_INTENT_TYPEHASH, intent)));
    }

    function cancelNonce(address vault, uint256 nonce) external nonReentrant {
        if ((vault != vaultA && vault != vaultB) || msg.sender != IStrategyVault(vault).curator()) {
            revert Unauthorized();
        }
        nonceUsed[vault][nonce] = true;
        emit NonceCancelled(vault, nonce);
    }

    function execute(Intent calldata a, Intent calldata b, bytes calldata signatureA,
        bytes calldata signatureB, FillPlan calldata plan) external nonReentrant returns (bytes32 batchId)
    {
        if (vaultA == address(0) || a.vault != vaultA || b.vault != vaultB) revert InvalidPair();
        _admit(a, signatureA, plan.feeAQuote);
        _admit(b, signatureB, plan.feeBQuote);
        bytes memory data = abi.encode(ExecutionKind.Pair, _domainSeparatorV4(), a, b, plan, msg.sender);
        batchId = keccak256(data);
        IStrategyVault(a.vault).beginSession(batchId, a.positionEpoch);
        IStrategyVault(b.vault).beginSession(batchId, b.positionEpoch);
        _unlock(data, batchId);
    }

    /// @notice Rests the signed sell leg against public swap flow. Needs the curator's
    /// FlowIntent signature and spends the nonce. execute or executeSingle later settle
    /// the same intent by its flow id, with the curator's Intent signature over it.
    function openFlow(Intent calldata intent, bytes calldata signature)
        external nonReentrant returns (bytes32 flowId)
    {
        if (vaultA == address(0) || (intent.vault != vaultA && intent.vault != vaultB)) revert InvalidPair();
        flowId = hashFlowIntent(intent);
        _validate(intent, flowId, signature, 0, false);
        if (_openFlowId(intent.vault) != bytes32(0)) revert FlowActive();
        nonceUsed[intent.vault][intent.nonce] = true;
        uint256 signedLimit = intent.sellToken0
            ? FullMath.mulDivRoundingUp(intent.minBuyAmount, CrossingMath.WAD, intent.sellAmount)
            : intent.minBuyAmount == 0
                ? type(uint256).max
                : FullMath.mulDiv(intent.sellAmount, CrossingMath.WAD, intent.minBuyAmount);
        uint256 price = IStrategyVault(intent.vault).openFlow(
            flowId, intent.positionEpoch, intent.sellToken0, intent.sellAmount, signedLimit, intent.deadline);
        _checkPrice(intent, price);
        _checkSignedAfterOpening(intent);
        emit FlowOpened(flowId, intent.vault, intent.nonce, price);
    }

    /// @dev On a pair whose reference is the hook, a FlowIntent must start after the second trading
    /// opened, so one refused before the opening, or valid from it, cannot rest at the frozen creation
    /// price. It does not prove when the signature was made: until a swap moves spot, the signed band
    /// is the only tie to the outside market.
    function _checkSignedAfterOpening(Intent calldata intent) private view {
        IStrategyVault vault = IStrategyVault(intent.vault);
        address hook = vault.oracle();
        if (hook == address(vault.poolKey().hooks) && intent.validAfter <= IVennorHook(hook).openedAt()) {
            revert IVennorHook.PoolNotOpen();
        }
    }

    function executeSingle(Intent calldata intent, bytes calldata signature, SingleFillPlan calldata plan)
        external nonReentrant returns (bytes32 batchId)
    {
        if (vaultA == address(0) || (intent.vault != vaultA && intent.vault != vaultB)) revert InvalidPair();
        _admit(intent, signature, plan.feeQuote);
        bytes memory data = abi.encode(ExecutionKind.Single, _domainSeparatorV4(), intent, plan, msg.sender);
        batchId = keccak256(data);
        IStrategyVault(intent.vault).beginSession(batchId, intent.positionEpoch);
        _unlock(data, batchId);
    }

    function _unlock(bytes memory data, bytes32 batchId) private {
        activeBatch = batchId;
        poolManager.unlock(data);
        if (activeBatch != bytes32(0)) revert Unauthorized();
    }

    /// @dev While the vault has an open flow, only the intent that opened it may settle: its
    /// FlowIntent digest must be the flow id, and the signature must be the curator's over the
    /// plain Intent digest of the same struct. The nonce, spent at open, is not checked again.
    /// With no flow open, today's checks run and the nonce is spent.
    function _admit(Intent calldata intent, bytes calldata signature, uint256 feeQuote) private {
        bytes32 flowId = _openFlowId(intent.vault);
        bool resume = flowId != bytes32(0);
        if (resume && flowId != hashFlowIntent(intent)) revert FlowActive();
        _validate(intent, hashIntent(intent), signature, feeQuote, resume);
        if (!resume) nonceUsed[intent.vault][intent.nonce] = true;
    }

    function _openFlowId(address vault) private view returns (bytes32) {
        (bool open,,,,, bytes32 id) = IStrategyVault(vault).flow();
        return open ? id : bytes32(0);
    }

    function _validate(Intent calldata intent, bytes32 digest, bytes calldata signature, uint256 feeQuote, bool resume)
        private view
    {
        IStrategyVault vault = IStrategyVault(intent.vault);
        if (intent.poolId != vault.poolId() || intent.policyHash != vault.policyHash()
            || intent.lower >= intent.upper || intent.minPriceWad == 0
            || intent.maxPriceWad < intent.minPriceWad) revert InvalidIntent();
        if (block.timestamp < intent.validAfter || block.timestamp > intent.deadline
            || intent.deadline < intent.validAfter) revert IntentNotLive();
        if (!resume && nonceUsed[intent.vault][intent.nonce]) revert NonceAlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(vault.curator(), digest, signature)) revert InvalidSignature();
        if (feeQuote > intent.maxExplicitFeeQuote) revert ExcessFee();
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        bytes32 batchId = activeBatch;
        if (msg.sender != address(poolManager) || batchId == bytes32(0) || keccak256(data) != batchId) {
            revert Unauthorized();
        }
        // Consume the exact, mode-bound callback before any vault or token interaction.
        activeBatch = bytes32(0);
        if (abi.decode(data, (ExecutionKind)) == ExecutionKind.Single) {
            (,, Intent memory intent, SingleFillPlan memory plan, address solver) =
                abi.decode(data, (ExecutionKind, bytes32, Intent, SingleFillPlan, address));
            (uint256 price,,) = IStrategyVault(intent.vault).sessionReference();
            _checkPrice(intent, price);
            Outcome memory outcome;
            (outcome.before0, outcome.before1) = IStrategyVault(intent.vault).prepareRebalance();
            _creditFlow(intent, outcome, batchId);
            _fill(intent, outcome, plan.residualBuy, plan.feeQuote, price, solver);
            _addPosition(intent, outcome);
            _finish(intent, outcome, price, plan.feeQuote, batchId);
            emit SingleSettled(batchId, intent.vault, solver, price);
        } else {
            _settlePair(data, batchId);
        }
        return "";
    }

    function _checkPrice(Intent memory intent, uint256 price) private pure {
        if (price < intent.minPriceWad || price > intent.maxPriceWad) revert PriceOutsideIntent();
    }

    function _addPosition(Intent memory intent, Outcome memory outcome) private {
        outcome.liquidity = IStrategyVault(intent.vault).addPosition(intent.lower, intent.upper, intent.minLiquidity);
    }

    function _settlePair(bytes calldata data, bytes32 batchId) private {
        (,, Intent memory a, Intent memory b, FillPlan memory plan, address solver) =
            abi.decode(data, (ExecutionKind, bytes32, Intent, Intent, FillPlan, address));
        (uint256 price, int24 tick, uint64 updatedAt) = IStrategyVault(a.vault).sessionReference();
        (uint256 otherPrice, int24 otherTick, uint64 otherTime) = IStrategyVault(b.vault).sessionReference();
        if (price != otherPrice || tick != otherTick || updatedAt != otherTime) revert ReferenceMismatch();
        _checkPrice(a, price);
        _checkPrice(b, price);

        Outcome memory oa;
        Outcome memory ob;
        (oa.before0, oa.before1) = IStrategyVault(a.vault).prepareRebalance();
        (ob.before0, ob.before1) = IStrategyVault(b.vault).prepareRebalance();
        _creditFlow(a, oa, batchId);
        _creditFlow(b, ob, batchId);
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
        _finish(a, oa, price, plan.feeAQuote, batchId);
        _finish(b, ob, price, plan.feeBQuote, batchId);
        emit BatchSettled(batchId, solver, price, matched0, matched1, plan.enableCross);
    }

    function _fill(Intent memory intent, Outcome memory outcome, uint256 quote,
        uint256 feeQuote, uint256 price, address solver) private
    {
        IStrategyVault vault = IStrategyVault(intent.vault);
        uint256 unmatched = intent.sellAmount - outcome.matchedSell;
        outcome.residualSell = unmatched - outcome.flowSell;
        // The quote prices the whole unmatched part of the leg. When flow sold some of it the
        // solver pays only for what is left; then unmatched >= flowSell > 0. With no flow the
        // quote is used untouched.
        uint256 residualBuy = outcome.flowSell == 0
            ? quote
            : FullMath.mulDivRoundingUp(quote, outcome.residualSell, unmatched);
        outcome.residualBuy = residualBuy;
        // Exact-input residual fills; a zero residual may not be disguised as
        // an output gift. Any tiny remainder is still explicitly priced.
        if ((outcome.residualSell == 0) != (residualBuy == 0)) revert InvalidFill();
        if (outcome.flowBuy + outcome.matchedBuy + residualBuy < intent.minBuyAmount) revert MinimumOutput();
        // What flow earned stays with the vault: the rest of the leg meets its own pro rata
        // share of the minimum. The rule also applies when only claims of the bought token
        // arrived, since donated sell claims can hide what flow sold.
        if ((outcome.flowSell != 0 || outcome.flowBuy != 0) && outcome.matchedBuy + residualBuy
            < FullMath.mulDivRoundingUp(intent.minBuyAmount, intent.sellAmount - outcome.flowSell, intent.sellAmount)
        ) revert MinimumOutput();
        if (residualBuy != 0) {
            IERC20 buyToken = IERC20(intent.sellToken0 ? vault.token1() : vault.token0());
            uint256 previous = buyToken.balanceOf(intent.vault);
            buyToken.safeTransferFrom(solver, intent.vault, residualBuy);
            if (buyToken.balanceOf(intent.vault) != previous + residualBuy) revert UnsupportedTokenBehavior();
            _pay(vault, solver, intent.sellToken0, outcome.residualSell);
        }
        if (feeQuote != 0) vault.paySettlement(solver, 0, feeQuote);
        outcome.costQuote = _legCost(intent.sellToken0, outcome.matchedSell, outcome.matchedBuy, price)
            + _legCost(intent.sellToken0, outcome.residualSell, residualBuy, price) + feeQuote;
    }

    /// @dev Credits only the order this exact intent opened; the amounts are the
    /// vault's own measurement of its claim balances.
    function _creditFlow(Intent memory intent, Outcome memory outcome, bytes32 batchId) private {
        (bytes32 flowId, uint256 sold, uint256 bought) = IStrategyVault(intent.vault).sessionFlow();
        if (flowId == bytes32(0) || flowId != hashFlowIntent(intent)) return;
        (outcome.flowSell, outcome.flowBuy) = (sold, bought);
        emit FlowSettled(batchId, intent.vault, sold, bought);
    }

    function _legCost(bool sell0, uint256 sold, uint256 bought, uint256 price)
        private pure returns (uint256)
    {
        uint256 valueSold = sell0 ? CrossingMath.valueCeil(sold, price) : sold;
        uint256 valueBought = sell0 ? bought : CrossingMath.valueFloor(bought, price);
        return valueSold > valueBought ? valueSold - valueBought : 0;
    }

    function _pay(IStrategyVault vault, address to, bool token0, uint256 amount) private {
        if (amount == 0) return;
        vault.paySettlement(to, token0 ? amount : 0, token0 ? 0 : amount);
    }

    function _finish(Intent memory intent, Outcome memory outcome, uint256 price,
        uint256 explicitFee, bytes32 batchId) private
    {
        IStrategyVault vault = IStrategyVault(intent.vault);
        uint256 beforeValue = CrossingMath.valueFloor(outcome.before0, price) + outcome.before1;
        uint256 charged = vault.finishSession(outcome.costQuote, price, beforeValue, intent.maxActionCostQuote);
        (uint256 after0, uint256 after1) = vault.totalAssets();
        emit VaultSettled(batchId, intent.vault, intent.nonce, intent.sellAmount - outcome.flowSell,
            outcome.matchedSell, outcome.matchedBuy, outcome.residualSell, outcome.residualBuy,
            explicitFee, charged, outcome.before0, outcome.before1, after0, after1, outcome.liquidity);
    }
}
