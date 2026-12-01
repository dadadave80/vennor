// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {StrategyVault} from "../src/StrategyVault.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "../src/VennorHook.sol";
import {VennorTypes} from "../src/VennorTypes.sol";
import {IReferenceOracle, IStrategyVault} from "../src/interfaces/IStrategyVault.sol";
import {consentAndActivate, renewConsent} from "./helpers/OpenConsent.sol";

contract VaultTestToken is ERC20 {
    uint8 private immutable _assetDecimals;
    bool public taxEnabled;

    constructor(uint8 d) ERC20("Asset", "ASSET") {
        _assetDecimals = d;
    }

    function decimals() public view override returns (uint8) {
        return _assetDecimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setTax(bool enabled) external {
        taxEnabled = enabled;
    }

    function _update(address from, address to, uint256 amount) internal override {
        if (taxEnabled && from != address(0) && to != address(0) && amount != 0) {
            super._update(from, to, amount - 1);
            super._update(from, address(0), 1);
        } else {
            super._update(from, to, amount);
        }
    }
}

contract VaultTestOracle is IReferenceOracle {
    uint256 public price;
    int24 public tick;
    uint64 public timestamp;

    function set(uint256 p, int24 t, uint64 ts) external {
        price = p;
        tick = t;
        timestamp = ts;
    }

    function read() external view returns (uint256, int24, uint64) {
        return (price, tick, timestamp);
    }
}

/// @dev Unit-test executor. Integration tests use the actual signed clearinghouse.
contract VaultBatchHarness is IUnlockCallback {
    IPoolManager internal immutable manager;
    uint256 public snapshot0;
    uint256 public snapshot1;
    uint256 public snapshotOffset;
    uint256 public gift0;
    uint256 public gift1;

    constructor(IPoolManager m) {
        manager = m;
    }

    function setSnapshotOffset(uint256 value) external {
        snapshotOffset = value;
    }

    function setGift(uint256 a0, uint256 a1) external {
        gift0 = a0;
        gift1 = a1;
    }

    function rebalance(IStrategyVault vault, int24 lower, int24 upper, uint256 fee, uint256 reported, uint256 cap)
        external
        returns (uint256 charged)
    {
        vault.beginSession(keccak256(abi.encode(vault, vault.positionEpoch())), vault.positionEpoch());
        return abi.decode(manager.unlock(abi.encode(vault, lower, upper, fee, reported, cap)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (IStrategyVault vault, int24 lower, int24 upper, uint256 fee, uint256 reported, uint256 cap) =
            abi.decode(data, (IStrategyVault, int24, int24, uint256, uint256, uint256));
        (uint256 before0, uint256 before1) = vault.prepareRebalance();
        snapshot0 = before0;
        snapshot1 = before1;
        (uint256 price,,) = vault.sessionReference();
        if (gift0 != 0) VaultTestToken(vault.token0()).mint(address(vault), gift0);
        if (gift1 != 0) VaultTestToken(vault.token1()).mint(address(vault), gift1);
        if (fee != 0) vault.paySettlement(address(0xFEE), 0, fee);
        vault.addPosition(lower, upper, 1);
        uint256 charged =
            vault.finishSession(reported, price, FullMath.mulDiv(before0, price, 1e18) + before1 + snapshotOffset, cap);
        return abi.encode(charged);
    }
}

abstract contract StrategyVaultFixture is Test {
    PoolManager internal manager;
    VaultTestToken internal asset0;
    VaultTestToken internal asset1;
    VaultTestOracle internal referenceOracle;
    VennorHook internal hook;
    VaultBatchHarness internal executor;
    StrategyVault internal vaultA;
    StrategyVault internal vaultB;
    PoolKey internal key;
    VennorTypes.Mandate internal policy;
    uint160 internal sqrtPrice;
    int24 internal referenceTick;
    address internal alice = address(0xA11CE);
    address internal curatorA = address(0xCA);
    address internal curatorB = address(0xCB);
    uint256 internal constant PRICE_WAD = 2e9;

    function setUp() public virtual {
        vm.warp(1_000_000);
        manager = new PoolManager(address(this));
        VaultTestToken x = new VaultTestToken(18);
        VaultTestToken y = new VaultTestToken(6);
        while (address(y) < address(x)) y = new VaultTestToken(6);
        (asset0, asset1) = (x, y);
        executor = new VaultBatchHarness(manager);
        referenceOracle = new VaultTestOracle();
        sqrtPrice = uint160(Math.sqrt(FullMath.mulDiv(PRICE_WAD, uint256(1) << 192, 1e18)));
        referenceTick = TickMath.getTickAtSqrtPrice(sqrtPrice);
        referenceOracle.set(PRICE_WAD, referenceTick, uint64(block.timestamp));
        hook = _deployHook();
        key = PoolKey(Currency.wrap(address(asset0)), Currency.wrap(address(asset1)), 3000, 60, IHooks(address(hook)));
        int24 center = (referenceTick / 60) * 60;
        if (referenceTick < center) center -= 60;
        policy = VennorTypes.Mandate({
            initialLower: center - 600,
            initialUpper: center + 600,
            minWidth: 120,
            maxWidth: 2400,
            maxCenterDeviation: 600,
            maxSpotDeviation: 600,
            minRebalanceInterval: 60,
            oracleMaxAge: 3600,
            depositClose: uint64(block.timestamp + 10),
            expiry: uint64(block.timestamp + 1 days),
            maxIdleBps: 1000,
            minBaseValueBps: 2000,
            maxBaseValueBps: 8000,
            maxActionCostBps: 100,
            sessionBudgetQuote: 1000e6,
            roundingToleranceQuote: 10
        });
        vaultA = new StrategyVault(manager, key, curatorA, address(executor), referenceOracle, policy, address(this));
        vaultB = new StrategyVault(manager, key, curatorB, address(executor), referenceOracle, policy, address(this));
        hook.registerVault(address(vaultA));
        hook.registerVault(address(vaultB));
        hook.seal();
        asset0.mint(address(this), 100e18);
        asset1.mint(address(this), 200_000e6);
        asset0.approve(address(vaultA), type(uint256).max);
        asset1.approve(address(vaultA), type(uint256).max);
        asset0.approve(address(vaultB), type(uint256).max);
        asset1.approve(address(vaultB), type(uint256).max);
    }

    function _deployHook() internal returns (VennorHook deployed) {
        bytes32 initHash =
            keccak256(abi.encodePacked(type(VennorHook).creationCode, abi.encode(manager, address(this))));
        for (uint256 i;; ++i) {
            bytes32 salt = bytes32(i);
            address candidate =
                address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
            if (uint160(candidate) & Hooks.ALL_HOOK_MASK == VENNOR_HOOK_FLAGS && candidate.code.length == 0) {
                return new VennorHook{salt: salt}(manager, address(this));
            }
        }
    }

    function _seed() internal {
        vaultA.deposit(10e18, 20_000e6, 1e18, alice);
        vaultB.deposit(10e18, 20_000e6, 1e18, alice);
    }

    function _activatePair() internal {
        _seed();
        manager.initialize(key, sqrtPrice);
        vm.warp(policy.depositClose);
        consentAndActivate(vm, vaultA);
        consentAndActivate(vm, vaultB);
    }

    function _advance() internal {
        uint256 nextTimestamp = vm.getBlockTimestamp() + policy.minRebalanceInterval;
        vm.warp(nextTimestamp);
        referenceOracle.set(PRICE_WAD, referenceTick, uint64(nextTimestamp));
    }

    function _accrueSwapFees() internal {
        PoolSwapTest router = new PoolSwapTest(manager);
        asset0.approve(address(router), type(uint256).max);
        asset1.approve(address(router), type(uint256).max);
        router.swap(
            key,
            SwapParams(true, -int256(0.1 ether), TickMath.MIN_SQRT_PRICE + 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }
}

contract StrategyVaultTest is StrategyVaultFixture {
    function test_initialDepositMintsFixedSharesAndTransfersBothAssets() public {
        (uint256 shares, uint256 used0, uint256 used1) = vaultA.deposit(10e18, 20_000e6, 1e18, alice);
        assertEq(shares, 1e18);
        assertEq(used0, 10e18);
        assertEq(used1, 20_000e6);
        assertEq(vaultA.balanceOf(alice), 1e18);
        assertEq(asset0.balanceOf(address(vaultA)), 10e18);
        assertEq(asset1.balanceOf(address(vaultA)), 20_000e6);
    }

    function test_secondSubscriptionIsProportionalAndDoesNotTakeExcess() public {
        _seed();
        (uint256 shares, uint256 used0, uint256 used1) = vaultA.deposit(5e18, 15_000e6, 5e17, address(this));
        assertEq(shares, 5e17);
        assertEq(used0, 5e18);
        assertEq(used1, 10_000e6);
        assertEq(vaultA.totalSupply(), 15e17);
    }

    function test_seedCannotBeHijackedAndSubscriptionsClose() public {
        vm.prank(alice);
        vm.expectRevert(bytes4(keccak256("Unauthorized()")));
        vaultA.deposit(1, 1, 1, alice);
        _seed();
        vm.warp(policy.depositClose);
        vm.expectRevert(bytes4(keccak256("SubscriptionClosed()")));
        vaultA.deposit(1e18, 2000e6, 1, alice);
    }

    function test_setupExitClosesForeverWithoutOracle() public {
        _seed();
        referenceOracle.set(0, 0, 0);
        vm.prank(alice);
        (uint256 a0, uint256 a1) = IStrategyVault(address(vaultA)).exit(1e18, alice, 10e18, 20_000e6);
        assertEq(a0, 10e18);
        assertEq(a1, 20_000e6);
        assertEq(vaultA.totalSupply(), 0);
        assertEq(uint256(IStrategyVault(address(vaultA)).phase()), uint256(VennorTypes.Phase.Closed));
        vm.expectRevert(bytes4(keccak256("SubscriptionClosed()")));
        vaultA.deposit(1e18, 2000e6, 1, alice);
    }

    function test_activationCreatesNativePositionsOwnedSeparatelyByEachVault() public {
        _activatePair();
        IStrategyVault va = IStrategyVault(address(vaultA));
        VennorTypes.Position memory pa = va.position();
        VennorTypes.Position memory pb = IStrategyVault(address(vaultB)).position();
        (uint128 coreA,,) = StateLibrary.getPositionInfo(
            manager, PoolId.wrap(va.poolId()), address(vaultA), pa.lower, pa.upper, bytes32(0)
        );
        (uint128 coreB,,) = StateLibrary.getPositionInfo(
            manager, PoolId.wrap(va.poolId()), address(vaultB), pb.lower, pb.upper, bytes32(0)
        );
        assertGt(coreA, 0);
        assertEq(coreA, pa.liquidity);
        assertEq(coreB, pb.liquidity);
        assertEq(va.positionEpoch(), 1);
        assertEq(uint256(va.phase()), uint256(VennorTypes.Phase.Active));
    }

    function test_exitIgnoresPausedManagementStaleOracleAndExpiry() public {
        _activatePair();
        IStrategyVault va = IStrategyVault(address(vaultA));
        uint128 originalLiquidity = va.position().liquidity;
        vm.prank(curatorA);
        va.setManagementPaused(true);
        referenceOracle.set(0, 0, 0);
        vm.warp(policy.expiry + 1);
        vm.prank(alice);
        (uint256 a0, uint256 a1) = va.exit(5e17, alice, 0, 0);
        assertGt(a0, 0);
        assertGt(a1, 0);
        assertEq(va.positionEpoch(), 2);
        assertEq(va.remainingBudgetQuote(), policy.sessionBudgetQuote / 2);
        assertEq(va.position().liquidity, originalLiquidity - originalLiquidity / 2);
        vm.prank(alice);
        va.exit(5e17, alice, 0, 0);
        assertEq(vaultA.totalSupply(), 0);
        assertEq(asset0.balanceOf(address(vaultA)), 0);
        assertEq(asset1.balanceOf(address(vaultA)), 0);
        assertEq(va.position().liquidity, 0);
        assertEq(uint256(va.phase()), uint256(VennorTypes.Phase.Closed));
    }

    function test_rebalanceChargesActualLossIncludingNativeRounding() public {
        _activatePair();
        _advance();
        IStrategyVault va = IStrategyVault(address(vaultA));
        uint256 charged = executor.rebalance(va, policy.initialLower, policy.initialUpper, 100e6, 100e6, 200e6);
        assertGe(charged, 100e6);
        assertLe(charged, 100e6 + policy.roundingToleranceQuote);
        assertEq(va.remainingBudgetQuote(), policy.sessionBudgetQuote - charged);
        assertEq(va.positionEpoch(), 2);
        assertEq(asset1.balanceOf(address(0xFEE)), 100e6);
    }

    function test_unexplainedLossAboveRoundingAllowanceReverts() public {
        _activatePair();
        _advance();
        vm.expectRevert(bytes4(keccak256("UnreconciledLoss()")));
        executor.rebalance(IStrategyVault(address(vaultA)), policy.initialLower, policy.initialUpper, 100e6, 0, 200e6);
    }

    function test_budgetDoesNotRefillWhenAssetsAreDonated() public {
        _activatePair();
        _advance();
        IStrategyVault va = IStrategyVault(address(vaultA));
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 100e6, 100e6, 200e6);
        uint256 budget = va.remainingBudgetQuote();
        asset0.mint(address(vaultA), 1e18);
        asset1.mint(address(vaultA), 2000e6);
        _advance();
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 0, 0, 100);
        assertLe(va.remainingBudgetQuote(), budget);
    }

    function test_lateCostFailureRevertsNativeRemovalPaymentAndNewPosition() public {
        _activatePair();
        _advance();
        IStrategyVault va = IStrategyVault(address(vaultA));
        VennorTypes.Position memory beforePosition = va.position();
        (uint256 before0, uint256 before1) = va.totalAssets();
        vm.expectRevert(bytes4(keccak256("CostLimitExceeded()")));
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 100e6, 0, 1);
        assertEq(va.position().liquidity, beforePosition.liquidity);
        (uint256 after0, uint256 after1) = va.totalAssets();
        assertEq(after0, before0);
        assertEq(after1, before1);
        assertEq(va.positionEpoch(), 1);
        assertEq(asset1.balanceOf(address(0xFEE)), 0);
        assertEq(va.remainingBudgetQuote(), policy.sessionBudgetQuote);
    }

    function test_invalidRangeCannotReplacePosition() public {
        _activatePair();
        _advance();
        vm.expectRevert(bytes4(keccak256("InvalidRange()")));
        executor.rebalance(IStrategyVault(address(vaultA)), policy.initialLower + 1, policy.initialUpper, 0, 0, 100);
    }

    function test_managementSessionRejectsUnauthorizedStaleAndRapidExecution() public {
        _activatePair();
        IStrategyVault va = IStrategyVault(address(vaultA));
        vm.expectRevert(bytes4(keccak256("Unauthorized()")));
        va.beginSession(bytes32(uint256(1)), 1);
        vm.expectRevert(bytes4(keccak256("TooSoon()")));
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 0, 0, 100);
        _advance();
        referenceOracle.set(0, referenceTick, uint64(block.timestamp));
        vm.expectRevert(bytes4(keccak256("InvalidReference()")));
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 0, 0, 100);
    }

    function test_swapFeesAreIncludedInFullInKindExit() public {
        _activatePair();
        _accrueSwapFees();
        IStrategyVault va = IStrategyVault(address(vaultA));
        (uint256 expected0, uint256 expected1) = va.totalAssets();
        vm.prank(alice);
        (uint256 paid0, uint256 paid1) = va.exit(1e18, alice, expected0, expected1);
        assertEq(paid0, expected0);
        assertEq(paid1, expected1);
        assertEq(va.position().liquidity, 0);
        assertEq(asset0.balanceOf(address(vaultA)), 0);
        assertEq(asset1.balanceOf(address(vaultA)), 0);
    }

    function test_preparedSnapshotIncludesAccruedSwapFeesAndMatchesRedeemableAssets() public {
        _activatePair();
        _accrueSwapFees();
        _advance();
        IStrategyVault va = IStrategyVault(address(vaultA));
        (uint256 expected0, uint256 expected1) = va.totalAssets();
        executor.rebalance(va, policy.initialLower, policy.initialUpper, 0, 0, 100);
        assertEq(executor.snapshot0(), expected0);
        assertEq(executor.snapshot1(), expected1);
    }

    function testFuzz_partialExitConservesBothAssetsWithAccruedFees(uint256 rawShares) public {
        uint256 shares = bound(rawShares, 1e12, 1e18 - 1e12);
        _activatePair();
        _accrueSwapFees();
        IStrategyVault va = IStrategyVault(address(vaultA));
        (uint256 before0, uint256 before1) = va.totalAssets();
        vm.prank(alice);
        (uint256 paid0, uint256 paid1) = va.exit(shares, alice, 0, 0);
        (uint256 after0, uint256 after1) = va.totalAssets();
        assertLe(paid0, FullMath.mulDiv(before0, shares, 1e18) + 1);
        assertLe(paid1, FullMath.mulDiv(before1, shares, 1e18) + 1);
        assertLe(paid0 + after0, before0);
        assertLe(paid1 + after1, before1);
        assertGe(paid0 + after0 + 1, before0);
        assertGe(paid1 + after1 + 1, before1);
        assertEq(va.remainingBudgetQuote(), FullMath.mulDiv(policy.sessionBudgetQuote, 1e18 - shares, 1e18));
    }

    function test_suppliedPortfolioSnapshotCannotBeInflated() public {
        _activatePair();
        _advance();
        executor.setSnapshotOffset(1);
        vm.expectRevert(bytes4(keccak256("InvalidState()")));
        executor.rebalance(IStrategyVault(address(vaultA)), policy.initialLower, policy.initialUpper, 0, 0, 100);
    }

    function test_profitableActionStillChargesExplicitCostWithoutRefillingBudget() public {
        _activatePair();
        _advance();
        IStrategyVault va = IStrategyVault(address(vaultA));
        executor.setGift(1e18, 2000e6);
        uint256 charged = executor.rebalance(va, policy.initialLower, policy.initialUpper, 100e6, 100e6, 200e6);
        assertEq(charged, 100e6);
        assertEq(va.remainingBudgetQuote(), policy.sessionBudgetQuote - 100e6);
    }

    function test_feeOnTransferAssetCannotMintShares() public {
        asset0.setTax(true);
        vm.expectRevert(bytes4(keccak256("UnsupportedTokenBehavior()")));
        vaultA.deposit(10e18, 20_000e6, 1e18, alice);
        assertEq(vaultA.totalSupply(), 0);
        assertEq(asset0.balanceOf(address(vaultA)), 0);
        assertEq(asset1.balanceOf(address(vaultA)), 0);
    }

    function test_incoherentReferencePriceAndTickRejectManagement() public {
        _activatePair();
        _advance();
        // Timestamp and reference tick are valid. Only the price scaling is wrong.
        referenceOracle.set(PRICE_WAD * 2, referenceTick, uint64(block.timestamp));
        vm.expectRevert(bytes4(keccak256("InvalidReference()")));
        executor.rebalance(IStrategyVault(address(vaultA)), policy.initialLower, policy.initialUpper, 0, 0, 100);
    }

    function test_referenceBelowAtomicPricePrecisionIsRejected() public {
        // Wide limits isolate price representability from the other mandate
        // checks. A low tick whose numeric WAD price floors to zero cannot be
        // made valid by supplying the smallest positive integer price.
        VennorHook precisionHook = _deployHook();
        PoolKey memory precisionKey = key;
        precisionKey.hooks = IHooks(address(precisionHook));
        VennorTypes.Mandate memory wide = policy;
        wide.maxSpotDeviation = 2_000_000;
        wide.maxCenterDeviation = 2_000_000;
        wide.maxIdleBps = 10_000;
        wide.minBaseValueBps = 0;
        wide.maxBaseValueBps = 10_000;
        StrategyVault preciseA =
            new StrategyVault(manager, precisionKey, curatorA, address(executor), referenceOracle, wide, address(this));
        StrategyVault preciseB =
            new StrategyVault(manager, precisionKey, curatorB, address(executor), referenceOracle, wide, address(this));
        renewConsent(vm, preciseA);
        precisionHook.registerVault(address(preciseA));
        precisionHook.registerVault(address(preciseB));
        precisionHook.seal();
        manager.initialize(precisionKey, sqrtPrice);
        asset0.approve(address(preciseA), type(uint256).max);
        asset1.approve(address(preciseA), type(uint256).max);
        preciseA.deposit(10e18, 20_000e6, 1e18, alice);
        vm.warp(wide.depositClose);
        referenceOracle.set(1, -500_000, uint64(block.timestamp));
        vm.expectRevert(bytes4(keccak256("InvalidReference()")));
        preciseA.activate(1);
    }
}
