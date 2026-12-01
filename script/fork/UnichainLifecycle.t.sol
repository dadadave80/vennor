// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {NativeFixture, NativeTestToken, NativeTestOracle} from "test/helpers/NativeFixture.sol";
import {DeployVennor} from "script/DeployVennor.s.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {VennorFactory} from "src/VennorFactory.sol";
import {VennorTypes} from "src/VennorTypes.sol";
import {StrategyVault} from "src/StrategyVault.sol";
import {PairClearinghouse} from "src/PairClearinghouse.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {VennorHook, VENNOR_HOOK_FLAGS} from "src/VennorHook.sol";

/// @dev Only the fork runner selects this test directory. All writes live on the simulated branch.
contract UnichainLifecycleTest is NativeFixture {
    address constant MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    address constant USDC = 0x31d0220469e10c4E71834a79b1f276d740d3768F;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    uint256 constant PRICE = 5e26; // atomic WETH per atomic USDC, scaled by 1e18 at 2,000 USDC/WETH.

    // Adding an in-range position rounds each token debit up. Its immediately withdrawable
    // principal rounds down, so at most one atom of each currency separates the ledgers.
    uint256 constant ROUNDING_WEI = PRICE / 1e18 + 1;

    struct Fill {
        uint256 nonce;
        uint256 sold;
        uint256 matchedSell;
        uint256 matchedBuy;
        uint256 residualSell;
        uint256 residualBuy;
        uint256 fee;
        uint256 cost;
        uint256 before0;
        uint256 before1;
        uint256 after0;
        uint256 after1;
        uint128 liquidity;
    }

    function setUp() public override {
        assertEq(block.chainid, 1301);
        assertEq(block.number, 69041742);
        assertEq(MANAGER.codehash, 0x7c5e10e0bd8580e13b48751e4cd7db6315577488d0f76b20bc6c8bcbe2646dc0);
        assertEq(USDC.codehash, 0xc2059a483ceeca165dfcc9727922e7c8c7b99710e84eca06cf765c235b133893);
        assertEq(WETH.codehash, 0xd0f1614c5dacfbd34f1c6f500f397009e4c9a8bfd4e02db353edb2253d9a8012);
        core = PoolManager(MANAGER);
        coin0 = NativeTestToken(USDC);
        coin1 = NativeTestToken(WETH);
        assertLt(uint160(USDC), uint160(WETH));
        assertEq(coin0.decimals(), 6);
        assertEq(coin1.decimals(), 18);
        address impl = address(uint160(uint256(vm.load(USDC, keccak256("org.zeppelinos.proxy.implementation")))));
        assertEq(impl, 0x67ce6DA63B1181557493A4A3D17b2Cfbfa7D54A1);
        assertEq(impl.codehash, 0x9703abef6df56fe9d7d0ac65ef89dd52f55ff929607ce78f20d2f4caae965af1);
        address admin = address(uint160(uint256(vm.load(USDC, keccak256("org.zeppelinos.proxy.admin")))));
        assertEq(admin, address(bytes20(hex"53b11b024816f7bf74cc13a1ba7f64be4a036afa")));
        // Fund only this fork actor. Preserve total supplies and upstream manager balances.
        deal(USDC, address(this), 100_000e6);
        deal(WETH, address(this), 50 ether);
        refFeed = new NativeTestOracle();
        initialSqrtPrice = uint160(Math.sqrt(FullMath.mulDiv(PRICE, 1 << 192, 1e18)));
        currentTick = TickMath.getTickAtSqrtPrice(initialSqrtPrice);
        center = currentTick / 60 * 60;
        refFeed.set(PRICE, currentTick, uint64(vm.getBlockTimestamp()));
    }

    function test_fixedBlockSeedActivatePairSingleExit() public {
        DeployVennor script = new DeployVennor();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 3);
        bytes memory bind = abi.encode(predicted);
        address ch = deployCode("ClearinghouseDeployer.sol:ClearinghouseDeployer", bind);
        address hh = deployCode("HookDeployer.sol:HookDeployer", bind);
        address vh = deployCode("VaultDeployer.sol:VaultDeployer", bind);
        VennorFactory factory = VennorFactory(
            deployCode(
                "VennorFactory.sol:VennorFactory",
                abi.encode(core, USDC, WETH, refFeed, ch, hh, vh, keccak256("Vennor Unichain Sepolia fork fixture v1"))
            )
        );
        assertEq(address(factory), predicted);
        VennorFactory.PairConfig memory cfg;
        cfg.manager = core;
        cfg.currency0 = USDC;
        cfg.currency1 = WETH;
        cfg.oracle = refFeed;
        cfg.fee = 3000;
        cfg.tickSpacing = 60;
        cfg.initialSqrtPriceX96 = initialSqrtPrice;
        cfg.curators = [vm.addr(MANAGER_KEY_1), vm.addr(MANAGER_KEY_2)];
        policy = VennorTypes.Mandate(
            center - 1200,
            center + 1200,
            120,
            3600,
            1200,
            600,
            60,
            3600,
            uint64(vm.getBlockTimestamp() + 10),
            uint64(vm.getBlockTimestamp() + 7 days),
            2000,
            1500,
            8500,
            100,
            1 ether,
            ROUNDING_WEI
        );
        cfg.mandates = [policy, policy];
        VennorFactory.Seed[2] memory seeds =
            [VennorFactory.Seed(investor1, 40_000e6, 20 ether), VennorFactory.Seed(investor2, 40_000e6, 20 ether)];
        (cfg.salt,) = script.mine(factory, address(this), cfg, seeds);
        coin0.approve(address(factory), 80_000e6);
        coin1.approve(address(factory), 40 ether);
        VennorFactory.Deployment memory d = factory.createPair(cfg, seeds);
        vault1 = StrategyVault(d.vaults[0]);
        vault2 = StrategyVault(d.vaults[1]);
        clearing = PairClearinghouse(d.clearinghouse);
        pool = vault1.poolKey();
        assertEq(uint160(d.hook) & Hooks.ALL_HOOK_MASK, VENNOR_HOOK_FLAGS);
        assertTrue(VennorHook(d.hook).isSealed());
        emit log_named_address("fork oracle", address(refFeed));
        emit log_named_address("fork clearinghouse deployer", ch);
        emit log_named_address("fork hook deployer", hh);
        emit log_named_address("fork vault deployer", vh);
        emit log_named_address("fork curator A", cfg.curators[0]);
        emit log_named_address("fork curator B", cfg.curators[1]);
        emit log_named_uint("fork rounding tolerance WETH wei", ROUNDING_WEI);
        emit log_named_address("fork factory", address(factory));
        emit log_named_address("fork clearinghouse", d.clearinghouse);
        emit log_named_address("fork hook", d.hook);
        emit log_named_address("fork vault A", d.vaults[0]);
        emit log_named_address("fork vault B", d.vaults[1]);
        emit log_named_bytes32("fork deployment ID", d.deploymentId);
        emit log_named_bytes32("fork pool ID", d.poolId);
        vm.warp(vm.getBlockTimestamp() + 11);
        // Each curator consents to opening at the creation price for the next hour.
        vm.prank(cfg.curators[0]);
        vault1.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        vm.prank(cfg.curators[1]);
        vault2.approveOpen(uint48(vm.getBlockTimestamp() + 1 hours));
        _activate(vault1, investor1, "A");
        _activate(vault2, investor2, "B");
        coin0.approve(address(clearing), type(uint256).max);
        coin1.approve(address(clearing), type(uint256).max);
        _settleAndExit();
    }

    function _activate(StrategyVault vault, address receiver, string memory leg) private {
        (uint256 pre0, uint256 pre1) = vault.totalAssets();
        assertEq(pre0, 40_000e6);
        assertEq(pre1, 20 ether);
        assertEq(vault.balanceOf(receiver), 1 ether);
        emit log_named_uint(string.concat("fork seed ", leg, " USDC atoms"), pre0);
        emit log_named_uint(string.concat("fork seed ", leg, " WETH atoms"), pre1);
        emit log_named_uint(string.concat("fork seed ", leg, " shares"), vault.balanceOf(receiver));
        uint128 minted = vault.activate(1);
        assertEq(minted, vault.position().liquidity);
        assertEq(vault.positionEpoch(), 1);
        (uint256 post0, uint256 post1) = vault.totalAssets();
        assertLe(pre0 - post0, 1);
        assertLe(pre1 - post1, 1);
        uint256 loss = (pre0 - post0) * (PRICE / 1e18) + pre1 - post1;
        assertLe(loss, ROUNDING_WEI);
        emit log_named_uint(string.concat("fork activation ", leg, " liquidity"), minted);
        emit log_named_uint(string.concat("fork activation ", leg, " rounding WETH wei"), loss);
    }

    function _fill(Vm.Log[] memory entries, bytes32 batch, StrategyVault vault, string memory label)
        private
        returns (Fill memory report)
    {
        uint256 count;
        for (uint256 i; i < entries.length; ++i) {
            Vm.Log memory e = entries[i];
            if (e.emitter != address(clearing) || e.topics[0] != PairClearinghouse.VaultSettled.selector) continue;
            if (address(uint160(uint256(e.topics[2]))) != address(vault)) continue;
            assertEq(e.topics[1], batch);
            report = abi.decode(e.data, (Fill));
            ++count;
        }
        assertEq(count, 1);
        assertEq(report.sold, report.matchedSell + report.residualSell);
        assertEq(report.fee, 0);
        (uint256 post0, uint256 post1) = vault.totalAssets();
        assertEq(report.after0, post0);
        assertEq(report.after1, post1);
        uint256 expected0;
        uint256 expected1;
        if (address(vault) == address(vault1)) {
            expected0 = report.before0 - report.sold;
            expected1 = report.before1 + report.matchedBuy + report.residualBuy;
        } else {
            expected0 = report.before0 + report.matchedBuy + report.residualBuy;
            expected1 = report.before1 - report.sold;
        }
        assertLe(expected0 - post0, 1);
        assertLe(expected1 - post1, 1);
        uint256 rounding = (expected0 - post0) * (PRICE / 1e18) + expected1 - post1;
        assertLe(rounding, ROUNDING_WEI);
        emit log_named_uint(string.concat(label, " matched sell atoms"), report.matchedSell);
        emit log_named_uint(string.concat(label, " matched buy atoms"), report.matchedBuy);
        emit log_named_uint(string.concat(label, " residual sell atoms"), report.residualSell);
        emit log_named_uint(string.concat(label, " residual buy atoms"), report.residualBuy);
        emit log_named_uint(string.concat(label, " charged WETH wei"), report.cost);
        emit log_named_uint(string.concat(label, " rounding WETH wei"), rounding);
    }

    function _bounded(bool first, bool sell0, uint256 sold, uint256 minimum, uint256 nonce)
        private
        view
        returns (PairClearinghouse.Intent memory i)
    {
        i = intent(first, sell0, sold, minimum);
        i.minPriceWad = PRICE;
        i.maxPriceWad = PRICE;
        i.maxActionCostQuote = 0.02 ether;
        i.maxExplicitFeeQuote = 0;
        i.nonce = nonce;
    }

    function _settleAndExit() private {
        vm.warp(vm.getBlockTimestamp() + 61);
        refFeed.set(PRICE, currentTick, uint64(vm.getBlockTimestamp()));
        PairClearinghouse.Intent memory a = _bounded(true, true, 2_000e6, 0.99 ether, 1);
        PairClearinghouse.Intent memory b = _bounded(false, false, 0.8 ether, 1_590e6, 1);
        uint256 budgetA = vault1.remainingBudgetQuote();
        uint256 budgetB = vault2.remainingBudgetQuote();
        vm.recordLogs();
        bytes32 paired = executePair(a, b, PairClearinghouse.FillPlan(true, 0.1994 ether, 0, 0, 0));
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
        Vm.Log[] memory entries = vm.getRecordedLogs();
        Fill memory fa = _fill(entries, paired, vault1, "fork paired A");
        Fill memory fb = _fill(entries, paired, vault2, "fork paired B");
        assertEq(fa.matchedSell, 1600e6);
        assertEq(fb.matchedSell, 0.8 ether);
        assertEq(fa.matchedSell, fb.matchedBuy);
        assertEq(fb.matchedSell, fa.matchedBuy);
        assertEq(fa.residualBuy, 0.1994 ether);
        assertEq(fb.residualBuy, 0);
        assertEq(budgetA - vault1.remainingBudgetQuote(), fa.cost);
        assertEq(budgetB - vault2.remainingBudgetQuote(), fb.cost);
        emit log_named_bytes32("fork paired settlement", paired);
        vm.warp(vm.getBlockTimestamp() + 61);
        refFeed.set(PRICE, currentTick, uint64(vm.getBlockTimestamp()));
        a = _bounded(true, true, 200e6, 0.099 ether, 2);
        budgetA = vault1.remainingBudgetQuote();
        vm.recordLogs();
        bytes32 single =
            clearing.executeSingle(a, sign(a, MANAGER_KEY_1), PairClearinghouse.SingleFillPlan(0.0997 ether, 0));
        fa = _fill(vm.getRecordedLogs(), single, vault1, "fork standalone A");
        assertEq(fa.matchedSell, 0);
        assertEq(fa.matchedBuy, 0);
        assertEq(fa.residualSell, 200e6);
        assertEq(fa.residualBuy, 0.0997 ether);
        assertEq(budgetA - vault1.remainingBudgetQuote(), fa.cost);
        emit log_named_bytes32("fork standalone settlement", single);
        assertEq(vault1.positionEpoch(), a.positionEpoch + 1);
        assertEq(vault2.positionEpoch(), b.positionEpoch + 1);
        _exit(vault1, investor1);
        _exit(vault2, investor2);
    }

    function _exit(StrategyVault v, address lp) private {
        uint256 old0 = coin0.balanceOf(lp);
        uint256 old1 = coin1.balanceOf(lp);
        uint256 supply = v.totalSupply();
        assertEq(supply, v.balanceOf(lp));
        vm.prank(lp);
        (uint256 a, uint256 b) = v.exit(supply, lp, 1, 1);
        assertEq(coin0.balanceOf(lp) - old0, a);
        assertEq(coin1.balanceOf(lp) - old1, b);
        assertEq(v.totalSupply(), 0);
        assertEq(uint8(v.phase()), uint8(VennorTypes.Phase.Closed));
        string memory label = address(v) == address(vault1) ? "fork exit A" : "fork exit B";
        emit log_named_uint(string.concat(label, " USDC atoms"), a);
        emit log_named_uint(string.concat(label, " WETH atoms"), b);
    }
}
