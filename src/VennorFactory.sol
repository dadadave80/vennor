// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/*
    \\\\         ////
     \\\\       ////
      \\\\             ___  _ __  _ __   ___  _ __
       \\\\   ////    / _ \| '_ \| '_ \ / _ \| '__|
        \\\\ ////    |  __/| | | | | | | (_) | |
         \\\\///      \___||_| |_|_| |_|\___/|_|
          \___/
*/

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {IReferenceOracle} from "src/interfaces/IStrategyVault.sol";
import {ClearinghouseDeployer} from "src/deploy/ClearinghouseDeployer.sol";
import {HookDeployer} from "src/deploy/HookDeployer.sol";
import {VaultDeployer} from "src/deploy/VaultDeployer.sol";

/// @notice Creates, registers and seeds both vaults for one fixed v4 environment in one transaction.
contract VennorFactory is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    struct PairConfig {
        IPoolManager manager;
        address currency0;
        address currency1;
        IReferenceOracle oracle;
        uint24 fee;
        int24 tickSpacing;
        uint160 initialSqrtPriceX96;
        address[2] curators;
        VennorTypes.Mandate[2] mandates;
        bytes32 salt;
    }

    struct Seed {
        address receiver;
        uint256 amount0;
        uint256 amount1;
    }

    struct Deployment {
        bytes32 deploymentId;
        address clearinghouse;
        address hook;
        address[2] vaults;
        bytes32 poolId;
        bytes32[2] policyHashes;
    }

    IPoolManager public immutable manager;
    address public immutable currency0;
    address public immutable currency1;
    IReferenceOracle public immutable oracle;
    ClearinghouseDeployer public immutable clearinghouseDeployer;
    HookDeployer public immutable hookDeployer;
    VaultDeployer public immutable vaultDeployer;
    bytes32 public immutable buildId;

    error InvalidConfiguration();
    error InvalidHookSalt();
    error DeploymentMismatch();
    error PairAlreadyCreated();
    error SeedMismatch();

    event PairCreated(
        bytes32 indexed deploymentId,
        address indexed payer,
        address clearinghouse,
        address hook,
        address vaultA,
        address vaultB,
        bytes32 poolId
    );
    event VaultSeeded(
        address indexed vault,
        address indexed receiver,
        uint256 amount0,
        uint256 amount1,
        uint256 donated0,
        uint256 donated1
    );

    constructor(
        IPoolManager manager_,
        address currency0_,
        address currency1_,
        IReferenceOracle oracle_,
        ClearinghouseDeployer clearinghouseDeployer_,
        HookDeployer hookDeployer_,
        VaultDeployer vaultDeployer_,
        bytes32 buildId_
    ) {
        if (
            address(manager_).code.length == 0 || address(oracle_).code.length == 0 || currency0_ >= currency1_
                || currency0_.code.length == 0 || currency1_.code.length == 0
                || address(clearinghouseDeployer_).code.length == 0 || address(hookDeployer_).code.length == 0
                || address(vaultDeployer_).code.length == 0 || buildId_ == bytes32(0)
                || clearinghouseDeployer_.factory() != address(this) || hookDeployer_.factory() != address(this)
                || vaultDeployer_.factory() != address(this)
        ) revert InvalidConfiguration();
        manager = manager_;
        currency0 = currency0_;
        currency1 = currency1_;
        oracle = oracle_;
        clearinghouseDeployer = clearinghouseDeployer_;
        hookDeployer = hookDeployer_;
        vaultDeployer = vaultDeployer_;
        buildId = buildId_;
    }

    function createPair(PairConfig calldata cfg, Seed[2] calldata seeds)
        external
        nonReentrant
        returns (Deployment memory deployment)
    {
        uint256 balance0 = IERC20(currency0).balanceOf(address(this));
        uint256 balance1 = IERC20(currency1).balanceOf(address(this));
        PoolKey memory key;
        (deployment, key) = _predict(cfg, seeds, msg.sender, true);
        if (deployment.clearinghouse.code.length != 0) revert PairAlreadyCreated();
        bytes32 id = deployment.deploymentId;
        PairClearinghouse clearinghouse = clearinghouseDeployer.deploy(_salt(id, "clearinghouse"), manager);
        VennorHook hook = hookDeployer.deploy(_salt(id, "hook"), manager);
        if (address(clearinghouse) != deployment.clearinghouse || address(hook) != deployment.hook) {
            revert DeploymentMismatch();
        }
        for (uint256 i; i < 2; ++i) {
            StrategyVault vault = vaultDeployer.deploy(
                _vaultSalt(id, i),
                manager,
                key,
                cfg.curators[i],
                address(clearinghouse),
                _pairOracle(cfg, address(hook)),
                cfg.mandates[i]
            );
            if (
                address(vault) != deployment.vaults[i] || vault.policyHash() != deployment.policyHashes[i]
                    || vault.poolId() != deployment.poolId
            ) revert DeploymentMismatch();
        }
        hook.registerVault(deployment.vaults[0]);
        hook.registerVault(deployment.vaults[1]);
        hook.seal();
        clearinghouse.registerPair(deployment.vaults[0], deployment.vaults[1]);
        manager.initialize(key, cfg.initialSqrtPriceX96);
        _pull(IERC20(currency0), balance0, seeds[0].amount0 + seeds[1].amount0);
        _pull(IERC20(currency1), balance1, seeds[0].amount1 + seeds[1].amount1);
        for (uint256 i; i < 2; ++i) _seed(deployment.vaults[i], seeds[i]);
        if (
            IERC20(currency0).balanceOf(address(this)) != balance0
                || IERC20(currency1).balanceOf(address(this)) != balance1
        ) {
            revert SeedMismatch();
        }
        emit PairCreated(
            id,
            msg.sender,
            address(clearinghouse),
            address(hook),
            deployment.vaults[0],
            deployment.vaults[1],
            deployment.poolId
        );
    }

    /// @notice Returns candidate addresses even for salts without the required hook flags, to permit offchain mining.
    function predictPair(PairConfig calldata cfg, Seed[2] calldata seeds, address payer)
        external
        view
        returns (Deployment memory deployment)
    {
        (deployment,) = _predict(cfg, seeds, payer, false);
    }

    function _predict(PairConfig calldata cfg, Seed[2] calldata seeds, address payer, bool checkFlags)
        private
        view
        returns (Deployment memory d, PoolKey memory key)
    {
        if (
            cfg.manager != manager || cfg.currency0 != currency0 || cfg.currency1 != currency1
                || (address(cfg.oracle) != address(0) && cfg.oracle != oracle) || payer == address(0) || cfg.fee > 1_000_000 || cfg.tickSpacing < TickMath.MIN_TICK_SPACING
                || cfg.tickSpacing > TickMath.MAX_TICK_SPACING || cfg.initialSqrtPriceX96 < TickMath.MIN_SQRT_PRICE
                || cfg.initialSqrtPriceX96 >= TickMath.MAX_SQRT_PRICE
        ) revert InvalidConfiguration();
        for (uint256 i; i < 2; ++i) {
            // A hook-referenced pair needs a fee of at least one tick (100 pips) and caps how far
            // from its reference a rebalance may install at fee / 100 - 1 ticks. The vault compares
            // whole ticks, so a cap of c admits a true displacement just under c + 1 ticks, which
            // stays inside one fee width: the break-even when a new range edge lies between the
            // reference and the displaced spot. A negative deviation is refused on any pair, as the
            // vault constructor refuses it.
            if (
                cfg.curators[i] == address(0) || seeds[i].receiver == address(0) || seeds[i].receiver == address(this)
                    || seeds[i].amount0 == 0 || seeds[i].amount1 == 0 || cfg.mandates[i].maxSpotDeviation < 0
                    || (address(cfg.oracle) == address(0)
                        && (cfg.fee < 100 || cfg.mandates[i].maxSpotDeviation > int24(uint24(cfg.fee / 100)) - 1))
            ) revert InvalidConfiguration();
        }
        bytes32 id =
            keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, address(this), payer, cfg, seeds, buildId));
        d.deploymentId = id;
        d.hook = hookDeployer.predict(_salt(id, "hook"), manager);
        if (checkFlags && uint160(d.hook) & Hooks.ALL_HOOK_MASK != VENNOR_HOOK_FLAGS) revert InvalidHookSalt();
        d.clearinghouse = clearinghouseDeployer.predict(_salt(id, "clearinghouse"), manager);
        key = PoolKey(Currency.wrap(currency0), Currency.wrap(currency1), cfg.fee, cfg.tickSpacing, IHooks(d.hook));
        d.poolId = PoolId.unwrap(key.toId());
        for (uint256 i; i < 2; ++i) {
            d.policyHashes[i] = keccak256(abi.encode(cfg.mandates[i]));
            d.vaults[i] = vaultDeployer.predict(
                _vaultSalt(id, i), manager, key, cfg.curators[i], d.clearinghouse, _pairOracle(cfg, d.hook), cfg.mandates[i]
            );
        }
    }

    /// @dev A zero oracle selects the pair's own hook as its price reference.
    function _pairOracle(PairConfig calldata cfg, address hook) private pure returns (IReferenceOracle) {
        return address(cfg.oracle) == address(0) ? IReferenceOracle(hook) : cfg.oracle;
    }

    function _salt(bytes32 id, bytes32 component) private pure returns (bytes32) {
        return keccak256(abi.encode(id, component));
    }

    function _vaultSalt(bytes32 id, uint256 i) private pure returns (bytes32) {
        return _salt(id, i == 0 ? bytes32("vaultA") : bytes32("vaultB"));
    }

    function _pull(IERC20 token, uint256 beforeBalance, uint256 amount) private {
        uint256 payerBefore = token.balanceOf(msg.sender);
        token.safeTransferFrom(msg.sender, address(this), amount);
        if (
            token.balanceOf(address(this)) != beforeBalance + amount
                || token.balanceOf(msg.sender) + amount != payerBefore
        ) {
            revert SeedMismatch();
        }
    }

    function _seed(address vaultAddress, Seed calldata seed) private {
        StrategyVault vault = StrategyVault(vaultAddress);
        IERC20 token0 = IERC20(currency0);
        IERC20 token1 = IERC20(currency1);
        uint256 donated0 = token0.balanceOf(vaultAddress);
        uint256 donated1 = token1.balanceOf(vaultAddress);
        token0.forceApprove(vaultAddress, seed.amount0);
        token1.forceApprove(vaultAddress, seed.amount1);
        (uint256 shares, uint256 used0, uint256 used1) = vault.deposit(seed.amount0, seed.amount1, 1e18, seed.receiver);
        token0.forceApprove(vaultAddress, 0);
        token1.forceApprove(vaultAddress, 0);
        if (
            shares != 1e18 || vault.balanceOf(seed.receiver) != shares || vault.totalSupply() != shares
                || used0 != seed.amount0 || used1 != seed.amount1 || token0.balanceOf(vaultAddress) != donated0 + used0
                || token1.balanceOf(vaultAddress) != donated1 + used1
                || token0.allowance(address(this), vaultAddress) != 0
                || token1.allowance(address(this), vaultAddress) != 0
        ) revert SeedMismatch();
        emit VaultSeeded(vaultAddress, seed.receiver, used0, used1, donated0, donated1);
    }
}
