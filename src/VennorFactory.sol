// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// External: OpenZeppelin
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// External: Uniswap
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";

// Internal
import {VennorTypes} from "src/VennorTypes.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {IReferenceOracle} from "src/interfaces/IReferenceOracle.sol";
import {ClearinghouseDeployer} from "src/deploy/ClearinghouseDeployer.sol";
import {HookDeployer} from "src/deploy/HookDeployer.sol";
import {VaultDeployer} from "src/deploy/VaultDeployer.sol";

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

/// @title VennorFactory
/// @notice Creates, registers and seeds both vaults for one fixed v4 environment in one transaction.
contract VennorFactory is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    //*//////////////////////////////////////////////////////////////////////////
    //                              STATE VARIABLES
    //////////////////////////////////////////////////////////////////////////*//

    IPoolManager public immutable manager;
    address public immutable currency0;
    address public immutable currency1;
    IReferenceOracle public immutable oracle;
    ClearinghouseDeployer public immutable clearinghouseDeployer;
    HookDeployer public immutable hookDeployer;
    VaultDeployer public immutable vaultDeployer;
    bytes32 public immutable buildId;

    //*//////////////////////////////////////////////////////////////////////////
    //                                   ERRORS
    //////////////////////////////////////////////////////////////////////////*//

    error InvalidConfiguration();
    error InvalidHookSalt();
    error DeploymentMismatch();
    error PairAlreadyCreated();
    error SeedMismatch();

    //*//////////////////////////////////////////////////////////////////////////
    //                                   EVENTS
    //////////////////////////////////////////////////////////////////////////*//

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

    //*//////////////////////////////////////////////////////////////////////////
    //                                CONSTRUCTOR
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Fixes the pool manager, token pair and deployment contracts for future pairs.
    /// @param _manager Uniswap v4 pool manager.
    /// @param _currency0 Lower-address ERC-20 token of the pair.
    /// @param _currency1 Higher-address ERC-20 token of the pair.
    /// @param _oracle External reference oracle accepted by this factory.
    /// @param _clearinghouseDeployer CREATE2 clearinghouse deployer bound to this factory.
    /// @param _hookDeployer CREATE2 hook deployer bound to this factory.
    /// @param _vaultDeployer CREATE2 vault deployer bound to this factory.
    /// @param _buildId Nonzero build identifier included in the deployment ID.
    constructor(
        IPoolManager _manager,
        address _currency0,
        address _currency1,
        IReferenceOracle _oracle,
        ClearinghouseDeployer _clearinghouseDeployer,
        HookDeployer _hookDeployer,
        VaultDeployer _vaultDeployer,
        bytes32 _buildId
    ) {
        if (
            address(_manager).code.length == 0 || address(_oracle).code.length == 0 || _currency0 >= _currency1
                || _currency0.code.length == 0 || _currency1.code.length == 0
                || address(_clearinghouseDeployer).code.length == 0 || address(_hookDeployer).code.length == 0
                || address(_vaultDeployer).code.length == 0 || _buildId == bytes32(0)
                || _clearinghouseDeployer.factory() != address(this) || _hookDeployer.factory() != address(this)
                || _vaultDeployer.factory() != address(this)
        ) revert InvalidConfiguration();
        manager = _manager;
        currency0 = _currency0;
        currency1 = _currency1;
        oracle = _oracle;
        clearinghouseDeployer = _clearinghouseDeployer;
        hookDeployer = _hookDeployer;
        vaultDeployer = _vaultDeployer;
        buildId = _buildId;
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                        PAIR CREATION AND PREDICTION
    //////////////////////////////////////////////////////////////////////////*//

    /// @notice Deploys and registers both vaults, initializes their pool and seeds each vault in one transaction.
    /// @param _cfg Pool settings, oracle selection, curators, mandates and salt for the pair.
    /// @param _seeds Token amounts supplied by the caller and the share receiver for each vault, in vault order.
    /// @return deployment_ Deployment ID, contract addresses, pool ID and both mandate hashes.
    function createPair(VennorTypes.PairConfig calldata _cfg, VennorTypes.Seed[2] calldata _seeds)
        external
        nonReentrant
        returns (VennorTypes.Deployment memory deployment_)
    {
        uint256 balance0 = IERC20(currency0).balanceOf(address(this));
        uint256 balance1 = IERC20(currency1).balanceOf(address(this));
        PoolKey memory key;
        (deployment_, key) = _predict(_cfg, _seeds, msg.sender, true);
        if (deployment_.clearinghouse.code.length != 0) revert PairAlreadyCreated();
        bytes32 id = deployment_.deploymentId;
        PairClearinghouse clearinghouse = clearinghouseDeployer.deploy(_salt(id, "clearinghouse"), manager);
        VennorHook hook = hookDeployer.deploy(_salt(id, "hook"), manager);
        if (address(clearinghouse) != deployment_.clearinghouse || address(hook) != deployment_.hook) {
            revert DeploymentMismatch();
        }
        for (uint256 i; i < 2; ++i) {
            StrategyVault vault = vaultDeployer.deploy(
                _vaultSalt(id, i),
                manager,
                key,
                _cfg.curators[i],
                address(clearinghouse),
                _pairOracle(_cfg, address(hook)),
                _cfg.mandates[i]
            );
            if (
                address(vault) != deployment_.vaults[i] || vault.policyHash() != deployment_.policyHashes[i]
                    || vault.poolId() != deployment_.poolId
            ) revert DeploymentMismatch();
        }
        hook.registerVault(deployment_.vaults[0]);
        hook.registerVault(deployment_.vaults[1]);
        hook.seal();
        clearinghouse.registerPair(deployment_.vaults[0], deployment_.vaults[1]);
        manager.initialize(key, _cfg.initialSqrtPriceX96);
        _pull(IERC20(currency0), balance0, _seeds[0].amount0 + _seeds[1].amount0);
        _pull(IERC20(currency1), balance1, _seeds[0].amount1 + _seeds[1].amount1);
        for (uint256 i; i < 2; ++i) _seed(deployment_.vaults[i], _seeds[i]);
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
            deployment_.vaults[0],
            deployment_.vaults[1],
            deployment_.poolId
        );
    }

    /// @notice Returns candidate addresses even for salts without the required hook flags, to permit offchain mining.
    /// @param _cfg Pair configuration to use for the prospective deployment.
    /// @param _seeds Seed amounts and share receivers that will be passed to createPair.
    /// @param _payer Expected caller of createPair, whose address is bound into the deployment ID.
    /// @return deployment_ Predicted contract addresses and identifiers for these inputs.
    function predictPair(VennorTypes.PairConfig calldata _cfg, VennorTypes.Seed[2] calldata _seeds, address _payer)
        external
        view
        returns (VennorTypes.Deployment memory deployment_)
    {
        (deployment_,) = _predict(_cfg, _seeds, _payer, false);
    }

    //*//////////////////////////////////////////////////////////////////////////
    //                              INTERNAL HELPERS
    //////////////////////////////////////////////////////////////////////////*//

    function _predict(VennorTypes.PairConfig calldata _cfg, VennorTypes.Seed[2] calldata _seeds, address _payer, bool _checkFlags)
        private
        view
        returns (VennorTypes.Deployment memory deployment_, PoolKey memory key_)
    {
        if (
            _cfg.manager != manager || _cfg.currency0 != currency0 || _cfg.currency1 != currency1
                || (address(_cfg.oracle) != address(0) && _cfg.oracle != oracle) || _payer == address(0) || _cfg.fee > 1_000_000 || _cfg.tickSpacing < TickMath.MIN_TICK_SPACING
                || _cfg.tickSpacing > TickMath.MAX_TICK_SPACING || _cfg.initialSqrtPriceX96 < TickMath.MIN_SQRT_PRICE
                || _cfg.initialSqrtPriceX96 >= TickMath.MAX_SQRT_PRICE
        ) revert InvalidConfiguration();
        for (uint256 i; i < 2; ++i) {
            // A hook-referenced pair needs a fee of at least one tick (100 pips) and caps how far
            // from its reference a rebalance may install at fee / 100 - 1 ticks. The vault compares
            // whole ticks, so a cap of c admits a true displacement just under c + 1 ticks, which
            // stays inside one fee width: the break-even when a new range edge lies between the
            // reference and the displaced spot. A negative deviation is refused on any pair, as the
            // vault constructor refuses it.
            if (
                _cfg.curators[i] == address(0) || _seeds[i].receiver == address(0) || _seeds[i].receiver == address(this)
                    || _seeds[i].amount0 == 0 || _seeds[i].amount1 == 0 || _cfg.mandates[i].maxSpotDeviation < 0
                    || (address(_cfg.oracle) == address(0)
                        && (_cfg.fee < 100 || _cfg.mandates[i].maxSpotDeviation > int24(uint24(_cfg.fee / 100)) - 1))
            ) revert InvalidConfiguration();
        }
        bytes32 id =
            keccak256(abi.encode(bytes32("Vennor-v1"), block.chainid, address(this), _payer, _cfg, _seeds, buildId));
        deployment_.deploymentId = id;
        deployment_.hook = hookDeployer.predict(_salt(id, "hook"), manager);
        if (_checkFlags && uint160(deployment_.hook) & Hooks.ALL_HOOK_MASK != VENNOR_HOOK_FLAGS) revert InvalidHookSalt();
        deployment_.clearinghouse = clearinghouseDeployer.predict(_salt(id, "clearinghouse"), manager);
        key_ = PoolKey(Currency.wrap(currency0), Currency.wrap(currency1), _cfg.fee, _cfg.tickSpacing, IHooks(deployment_.hook));
        deployment_.poolId = PoolId.unwrap(key_.toId());
        for (uint256 i; i < 2; ++i) {
            deployment_.policyHashes[i] = keccak256(abi.encode(_cfg.mandates[i]));
            deployment_.vaults[i] = vaultDeployer.predict(
                _vaultSalt(id, i), manager, key_, _cfg.curators[i], deployment_.clearinghouse, _pairOracle(_cfg, deployment_.hook), _cfg.mandates[i]
            );
        }
    }

    /// @dev A zero oracle selects the pair's own hook as its price reference.
    function _pairOracle(VennorTypes.PairConfig calldata _cfg, address _hook) private pure returns (IReferenceOracle referenceOracle_) {
        return address(_cfg.oracle) == address(0) ? IReferenceOracle(_hook) : _cfg.oracle;
    }

    function _salt(bytes32 _id, bytes32 _component) private pure returns (bytes32 salt_) {
        return keccak256(abi.encode(_id, _component));
    }

    function _vaultSalt(bytes32 _id, uint256 _i) private pure returns (bytes32 salt_) {
        return _salt(_id, _i == 0 ? bytes32("vaultA") : bytes32("vaultB"));
    }

    function _pull(IERC20 _token, uint256 _beforeBalance, uint256 _amount) private {
        uint256 payerBefore = _token.balanceOf(msg.sender);
        _token.safeTransferFrom(msg.sender, address(this), _amount);
        if (
            _token.balanceOf(address(this)) != _beforeBalance + _amount
                || _token.balanceOf(msg.sender) + _amount != payerBefore
        ) {
            revert SeedMismatch();
        }
    }

    function _seed(address _vaultAddress, VennorTypes.Seed calldata _seedConfig) private {
        StrategyVault vault = StrategyVault(_vaultAddress);
        IERC20 token0 = IERC20(currency0);
        IERC20 token1 = IERC20(currency1);
        uint256 donated0 = token0.balanceOf(_vaultAddress);
        uint256 donated1 = token1.balanceOf(_vaultAddress);
        token0.forceApprove(_vaultAddress, _seedConfig.amount0);
        token1.forceApprove(_vaultAddress, _seedConfig.amount1);
        (uint256 shares, uint256 used0, uint256 used1) = vault.deposit(_seedConfig.amount0, _seedConfig.amount1, 1e18, _seedConfig.receiver);
        token0.forceApprove(_vaultAddress, 0);
        token1.forceApprove(_vaultAddress, 0);
        if (
            shares != 1e18 || vault.balanceOf(_seedConfig.receiver) != shares || vault.totalSupply() != shares
                || used0 != _seedConfig.amount0 || used1 != _seedConfig.amount1 || token0.balanceOf(_vaultAddress) != donated0 + used0
                || token1.balanceOf(_vaultAddress) != donated1 + used1
                || token0.allowance(address(this), _vaultAddress) != 0
                || token1.allowance(address(this), _vaultAddress) != 0
        ) revert SeedMismatch();
        emit VaultSeeded(_vaultAddress, _seedConfig.receiver, used0, used1, donated0, donated1);
    }
}
