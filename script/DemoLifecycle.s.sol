// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @notice The demo pair's public lifecycle, one stage per `forge script --sig` invocation, so
/// the waits between stages are real: activate, a first public swap, open a flow, swaps that
/// fill it, settle, exit. `VENNOR_HOOK` names the pair; every other address is read from it.
/// The sender swaps, solves and holds the seed shares; each vault's curator signs and consents.
/// The checks after each call run only in the script's simulation. Evidence comes from the
/// mined receipts.
contract DemoLifecycle is Script {
    using PoolIdLibrary for PoolKey;

    /// @dev Universal Router 2.1.x and Permit2 on Unichain Sepolia.
    address constant ROUTER = 0xDf38F24fE153761634Be942F9d859f3DBA857E95;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes1 constant V4_SWAP = 0x10;
    uint8 constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 constant SETTLE_ALL = 0x0c;
    uint8 constant TAKE_ALL = 0x0f;

    /// @dev Vault A sells this much token0 through the flow.
    uint256 constant FLOW_SELL = 10 ether;
    /// @dev The flow's intent is live, and its order rests, for this long after it opens.
    uint64 constant FLOW_TTL = 1 hours;
    /// @dev The curator's signed price band around the demo pair's synthetic 1:1 price.
    uint256 constant BAND_LOW = 0.99 ether;
    uint256 constant BAND_HIGH = 1.01 ether;
    uint256 constant MAX_ACTION_COST = 0.1 ether;

    /// @dev The router's 2.1.x layout, with `minHopPriceX36`. The vendored `IV4Router` struct has
    /// the five-field 2.0 layout, which this router would decode misaligned.
    struct ExactInputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        uint256 minHopPriceX36;
        bytes hookData;
    }

    /// @notice Each curator consents to opening at the pool's current price for the next hour;
    /// then both vaults activate. The first swap must follow inside that hour.
    function activate() external {
        (VennorHook hook, StrategyVault[2] memory v) = _pair();
        for (uint256 i; i < 2; ++i) {
            require(v[i].oracle() == address(hook), "pair is not hook-referenced");
            vm.startBroadcast(v[i].curator());
            v[i].approveOpen(uint48(block.timestamp + 1 hours));
            vm.stopBroadcast();
        }
        for (uint256 i; i < 2; ++i) {
            vm.startBroadcast(v[i].curator());
            v[i].activate(1);
            vm.stopBroadcast();
            require(v[i].phase() == VennorTypes.Phase.Active, "not active");
        }
    }

    /// @notice A public exact-input swap. The first one opens trading.
    function swap(bool zeroForOne, uint256 amountIn) external {
        (VennorHook hook, StrategyVault[2] memory v) = _pair();
        _swap(v[0].poolKey(), zeroForOne, amountIn, 0);
        (,,, bool tradingOpen) = hook.mark();
        require(tradingOpen, "trading did not open");
    }

    /// @notice Vault A's curator signs a FlowIntent to sell `FLOW_SELL` token0, and the sender
    /// opens it: the leg rests with the hook as vault A's own claims. On this hook-referenced pair
    /// the FlowIntent must start after the second trading opened, so this stage runs in a later
    /// second than the first swap.
    function openFlow() external {
        (VennorHook hook, StrategyVault[2] memory v) = _pair();
        StrategyVault vault = v[0];
        PairClearinghouse clearing = PairClearinghouse(vault.clearinghouse());
        uint64 validAfter = uint64(block.timestamp);
        uint48 openedAt = hook.openedAt();
        require(openedAt != 0 && validAfter > openedAt, "open the flow in a second after the opening swap");
        require(validAfter + FLOW_TTL <= vault.mandate().expiry, "flow would outlive the mandate");
        PairClearinghouse.Intent memory intent = _intent(vault, true, FLOW_SELL, validAfter);
        bytes32 flowId = clearing.hashFlowIntent(intent);
        bytes memory signature = _sign(vault.curator(), flowId, _typedData("FlowIntent", intent, address(clearing)));
        vm.startBroadcast(_sender());
        clearing.openFlow(intent, signature);
        vm.stopBroadcast();
        (bool open,,,,, bytes32 id) = vault.flow();
        require(open && id == flowId, "flow did not open");
    }

    /// @notice A public swap against the resting order. `gasLimit` 0 leaves the limit to forge.
    function fillSwap(uint256 amountIn, uint256 gasLimit) external {
        (VennorHook hook, StrategyVault[2] memory v) = _pair();
        StrategyVault vault = _flowVault(v);
        (, bool sellToken0,,,,) = vault.flow();
        PoolKey memory key = vault.poolKey();
        IPoolManager manager = IPoolManager(vault.poolManager());
        uint256 sellId = (sellToken0 ? key.currency0 : key.currency1).toId();
        uint256 escrow = manager.allowance(address(vault), address(hook), sellId);
        (uint160 spotBefore,,,) = StateLibrary.getSlot0(manager, key.toId());
        _swap(key, !sellToken0, amountIn, gasLimit);
        (uint160 spotAfter,,,) = StateLibrary.getSlot0(manager, key.toId());
        require(manager.allowance(address(vault), address(hook), sellId) < escrow, "the order did not fill");
        require(spotAfter == spotBefore, "the order did not absorb the whole swap");
    }

    /// @notice The curator signs the plain Intent of the open flow and the sender settles it
    /// with `executeSingle`, buying whatever flow left of the leg at the reference.
    function settle() external {
        (VennorHook hook, StrategyVault[2] memory v) = _pair();
        StrategyVault vault = _flowVault(v);
        (, bool sellToken0, uint64 deadline, uint256 sellStart,, bytes32 flowId) = vault.flow();
        PairClearinghouse clearing = PairClearinghouse(vault.clearinghouse());
        PairClearinghouse.Intent memory intent = _intent(vault, sellToken0, sellStart, deadline - FLOW_TTL);
        require(clearing.hashFlowIntent(intent) == flowId, "open flow is not this script's");
        PoolKey memory key = vault.poolKey();
        uint256 unsold = IPoolManager(vault.poolManager()).allowance(
            address(vault), address(hook), (sellToken0 ? key.currency0 : key.currency1).toId()
        );
        // The quote prices the whole leg at the reference the session will load; the
        // clearinghouse scales it to the part flow left.
        (uint256 price,,) = hook.read();
        uint256 quote = sellToken0
            ? FullMath.mulDivRoundingUp(sellStart, price, 1 ether)
            : FullMath.mulDivRoundingUp(sellStart, 1 ether, price);
        uint256 pay = FullMath.mulDivRoundingUp(quote, unsold, sellStart);
        bytes memory signature =
            _sign(vault.curator(), clearing.hashIntent(intent), _typedData("Intent", intent, address(clearing)));
        vm.startBroadcast(_sender());
        if (pay != 0) IERC20(Currency.unwrap(sellToken0 ? key.currency1 : key.currency0)).approve(address(clearing), pay);
        clearing.executeSingle(intent, signature, PairClearinghouse.SingleFillPlan(quote, 0));
        vm.stopBroadcast();
        (bool open,,,,,) = vault.flow();
        require(!open && vault.positionEpoch() == intent.positionEpoch + 1, "flow not settled");
    }

    /// @notice The sender exits all its shares of both vaults in kind.
    function exit() external {
        (, StrategyVault[2] memory v) = _pair();
        address holder = _sender();
        for (uint256 i; i < 2; ++i) {
            uint256 shares = v[i].balanceOf(holder);
            if (shares == 0) continue;
            uint256 supply = v[i].totalSupply();
            (uint256 a0, uint256 a1) = v[i].totalAssets();
            uint256 min0 = FullMath.mulDiv(a0, shares, supply) * 99 / 100;
            uint256 min1 = FullMath.mulDiv(a1, shares, supply) * 99 / 100;
            vm.startBroadcast(holder);
            v[i].exit(shares, holder, min0, min1);
            vm.stopBroadcast();
        }
    }

    function _pair() private view returns (VennorHook hook, StrategyVault[2] memory v) {
        hook = VennorHook(vm.envAddress("VENNOR_HOOK"));
        require(hook.isSealed(), "hook not sealed");
        v = [StrategyVault(hook.vaults(0)), StrategyVault(hook.vaults(1))];
    }

    function _flowVault(StrategyVault[2] memory v) private view returns (StrategyVault) {
        for (uint256 i; i < 2; ++i) {
            (bool open,,,,,) = v[i].flow();
            if (open) return v[i];
        }
        revert("no open flow");
    }

    /// @dev Every field is fixed by the vault's state while the flow is open, the leg and the
    /// time it opened, so the settle stage rebuilds the exact struct the curator signed.
    function _intent(StrategyVault vault, bool sellToken0, uint256 sellAmount, uint64 validAfter)
        private
        view
        returns (PairClearinghouse.Intent memory)
    {
        VennorTypes.Position memory p = vault.position();
        return PairClearinghouse.Intent({
            vault: address(vault),
            poolId: vault.poolId(),
            policyHash: vault.policyHash(),
            positionEpoch: vault.positionEpoch(),
            nonce: validAfter,
            validAfter: validAfter,
            deadline: validAfter + FLOW_TTL,
            lower: p.lower,
            upper: p.upper,
            sellToken0: sellToken0,
            sellAmount: sellAmount,
            minBuyAmount: sellToken0
                ? FullMath.mulDiv(sellAmount, BAND_LOW, 1 ether)
                : FullMath.mulDiv(sellAmount, 1 ether, BAND_HIGH),
            minLiquidity: 1,
            maxActionCostQuote: MAX_ACTION_COST,
            maxExplicitFeeQuote: 0,
            minPriceWad: BAND_LOW,
            maxPriceWad: BAND_HIGH
        });
    }

    /// @dev An exact-input single-pool swap through the Universal Router, paid through Permit2.
    function _swap(PoolKey memory key, bool zeroForOne, uint256 amountIn, uint256 gasLimit) private {
        require(amountIn != 0 && amountIn <= type(uint128).max, "swap amount");
        (Currency input, Currency output) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInputSingleParams(key, zeroForOne, uint128(amountIn), 0, 0, ""));
        params[1] = abi.encode(input, amountIn);
        params[2] = abi.encode(output, uint256(0));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(abi.encodePacked(SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL), params);
        address swapper = _sender();
        address token = Currency.unwrap(input);
        vm.startBroadcast(swapper);
        if (IERC20(token).allowance(swapper, PERMIT2) < amountIn) IERC20(token).approve(PERMIT2, amountIn);
        (uint160 allowed, uint48 expiration,) = IAllowanceTransfer(PERMIT2).allowance(swapper, token, ROUTER);
        if (allowed < amountIn || expiration < block.timestamp + 10 minutes) {
            IAllowanceTransfer(PERMIT2).approve(token, ROUTER, uint160(amountIn), uint48(block.timestamp + 1 hours));
        }
        uint256 deadline = block.timestamp + 10 minutes;
        if (gasLimit == 0) IUniversalRouter(ROUTER).execute(abi.encodePacked(V4_SWAP), inputs, deadline);
        else IUniversalRouter(ROUTER).execute{gas: gasLimit}(abi.encodePacked(V4_SWAP), inputs, deadline);
        vm.stopBroadcast();
    }

    /// @dev The script's signer: its only wallet (`--account`, `--private-key`), else `--sender`.
    function _sender() private returns (address) {
        address[] memory wallets = vm.getWallets();
        return wallets.length != 0 ? wallets[0] : msg.sender;
    }

    /// @dev Signs with the curator's key when forge holds it. Otherwise the node signs the typed
    /// data, as a loopback Anvil does for its unlocked accounts.
    function _sign(address signer, bytes32 digest, string memory typedData) private returns (bytes memory signature) {
        address[] memory wallets = vm.getWallets();
        bool held;
        for (uint256 i; i < wallets.length; ++i) {
            if (wallets[i] == signer) held = true;
        }
        if (held) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(signer, digest);
            signature = abi.encodePacked(r, s, v);
        } else {
            require(vm.eip712HashTypedData(typedData) == digest, "typed data differs from the contract's digest");
            signature = vm.rpc("eth_signTypedData_v4", string.concat('["', vm.toString(signer), '",', typedData, "]"));
        }
        require(ECDSA.recover(digest, signature) == signer, "not the curator's signature");
    }

    function _typedData(string memory primaryType, PairClearinghouse.Intent memory i, address clearinghouse)
        private
        view
        returns (string memory)
    {
        string memory fields = string.concat(
            '[{"name":"vault","type":"address"},{"name":"poolId","type":"bytes32"},',
            '{"name":"policyHash","type":"bytes32"},{"name":"positionEpoch","type":"uint256"},',
            '{"name":"nonce","type":"uint256"},{"name":"validAfter","type":"uint64"},',
            '{"name":"deadline","type":"uint64"},{"name":"lower","type":"int24"},{"name":"upper","type":"int24"},',
            '{"name":"sellToken0","type":"bool"},{"name":"sellAmount","type":"uint256"},',
            '{"name":"minBuyAmount","type":"uint256"},{"name":"minLiquidity","type":"uint128"},',
            '{"name":"maxActionCostQuote","type":"uint256"},{"name":"maxExplicitFeeQuote","type":"uint256"},',
            '{"name":"minPriceWad","type":"uint256"},{"name":"maxPriceWad","type":"uint256"}]'
        );
        string memory message = string.concat(
            '{"vault":"',
            vm.toString(i.vault),
            '","poolId":"',
            vm.toString(i.poolId),
            '","policyHash":"',
            vm.toString(i.policyHash),
            '","positionEpoch":"',
            vm.toString(i.positionEpoch),
            '","nonce":"',
            vm.toString(i.nonce),
            '","validAfter":"',
            vm.toString(uint256(i.validAfter)),
            '","deadline":"',
            vm.toString(uint256(i.deadline)),
            '","lower":"',
            vm.toString(int256(i.lower)),
            '","upper":"',
            vm.toString(int256(i.upper))
        );
        message = string.concat(
            message,
            '","sellToken0":',
            i.sellToken0 ? "true" : "false",
            ',"sellAmount":"',
            vm.toString(i.sellAmount),
            '","minBuyAmount":"',
            vm.toString(i.minBuyAmount),
            '","minLiquidity":"',
            vm.toString(uint256(i.minLiquidity)),
            '","maxActionCostQuote":"',
            vm.toString(i.maxActionCostQuote),
            '","maxExplicitFeeQuote":"',
            vm.toString(i.maxExplicitFeeQuote),
            '","minPriceWad":"',
            vm.toString(i.minPriceWad),
            '","maxPriceWad":"',
            vm.toString(i.maxPriceWad),
            '"}'
        );
        return string.concat(
            '{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},',
            '{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],"',
            primaryType,
            '":',
            fields,
            '},"primaryType":"',
            primaryType,
            '","domain":{"name":"VennorClearinghouse","version":"1","chainId":',
            vm.toString(block.chainid),
            ',"verifyingContract":"',
            vm.toString(clearinghouse),
            '"},"message":',
            message,
            "}"
        );
    }
}
