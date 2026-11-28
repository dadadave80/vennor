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
    }

    bytes32 public constant INTENT_TYPEHASH = keccak256(
        "Intent(address vault,bytes32 poolId,bytes32 policyHash,uint256 positionEpoch,uint256 nonce,uint64 validAfter,uint64 deadline,int24 lower,int24 upper,bool sellToken0,uint256 sellAmount,uint256 minBuyAmount,uint128 minLiquidity,uint256 maxActionCostQuote,uint256 maxExplicitFeeQuote,uint256 minPriceWad,uint256 maxPriceWad)"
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

    event PairRegistered(address indexed vaultA, address indexed vaultB);
    event NonceCancelled(address indexed vault, uint256 indexed nonce);
    event SingleSettled(bytes32 indexed batchId, address indexed vault, address indexed solver, uint256 priceWad);
    event BatchSettled(bytes32 indexed batchId, address indexed solver, uint256 priceWad,
        uint256 matched0, uint256 matched1, bool crossingEnabled);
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
        _validate(a, signatureA, plan.feeAQuote);
        _validate(b, signatureB, plan.feeBQuote);
        nonceUsed[a.vault][a.nonce] = true;
        nonceUsed[b.vault][b.nonce] = true;
        bytes memory data = abi.encode(ExecutionKind.Pair, _domainSeparatorV4(), a, b, plan, msg.sender);
        batchId = keccak256(data);
        IStrategyVault(a.vault).beginSession(batchId, a.positionEpoch);
        IStrategyVault(b.vault).beginSession(batchId, b.positionEpoch);
        _unlock(data, batchId);
    }

    function executeSingle(Intent calldata intent, bytes calldata signature, SingleFillPlan calldata plan)
        external nonReentrant returns (bytes32 batchId)
    {
        if (vaultA == address(0) || (intent.vault != vaultA && intent.vault != vaultB)) revert InvalidPair();
        _validate(intent, signature, plan.feeQuote);
        nonceUsed[intent.vault][intent.nonce] = true;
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

    function _validate(Intent calldata intent, bytes calldata signature, uint256 feeQuote) private view {
        IStrategyVault vault = IStrategyVault(intent.vault);
        if (intent.poolId != vault.poolId() || intent.policyHash != vault.policyHash()
            || intent.lower >= intent.upper || intent.minPriceWad == 0
            || intent.maxPriceWad < intent.minPriceWad) revert InvalidIntent();
        if (block.timestamp < intent.validAfter || block.timestamp > intent.deadline
            || intent.deadline < intent.validAfter) revert IntentNotLive();
        if (nonceUsed[intent.vault][intent.nonce]) revert NonceAlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(vault.curator(), hashIntent(intent), signature)) revert InvalidSignature();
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
        uint256 matched0;
        uint256 matched1;
        if (plan.enableCross && a.sellToken0 != b.sellToken0) {
            (matched0, matched1) = CrossingMath.cross(
                a.sellToken0 ? a.sellAmount : b.sellAmount,
                a.sellToken0 ? b.sellAmount : a.sellAmount, price);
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

    function _fill(Intent memory intent, Outcome memory outcome, uint256 residualBuy,
        uint256 feeQuote, uint256 price, address solver) private
    {
        IStrategyVault vault = IStrategyVault(intent.vault);
        outcome.residualSell = intent.sellAmount - outcome.matchedSell;
        outcome.residualBuy = residualBuy;
        // Exact-input residual fills; a zero residual may not be disguised as
        // an output gift. Any tiny remainder is still explicitly priced.
        if ((outcome.residualSell == 0) != (residualBuy == 0)) revert InvalidFill();
        if (outcome.matchedBuy + residualBuy < intent.minBuyAmount) revert MinimumOutput();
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
        emit VaultSettled(batchId, intent.vault, intent.nonce, intent.sellAmount,
            outcome.matchedSell, outcome.matchedBuy, outcome.residualSell, outcome.residualBuy,
            explicitFee, charged, outcome.before0, outcome.before1, after0, after1, outcome.liquidity);
    }
}
