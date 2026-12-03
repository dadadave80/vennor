// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployVennor} from "../../script/DeployVennor.s.sol";
import {VennorFactory} from "../../src/VennorFactory.sol";
import {VennorTypes} from "../../src/VennorTypes.sol";
import {WorkspaceRebalancer} from "./WorkspaceRebalancer.sol";

/// @notice Stage only the workspace pair. Call the runner's activate(clearinghouse) after depositClose.
contract StageWorkspace is DeployVennor {
    function stageWorkspace(uint64 _depositClose) external returns (address runner_, address clearinghouse_) {
        VennorFactory factory = VennorFactory(0x69e12776bE3d6347cC910AbcAB38c44CaF7502F7);
        require(block.chainid == 1301 && address(factory).codehash ==
            0x8e49a4d90e6c59545e64f8ef68bd4da756a54b5cef1a8978550fed74df609e61, "Unexpected Sepolia factory");
        require(_depositClose > block.timestamp && _depositClose <= block.timestamp + 1 hours, "Check deposit window");
        address payer = getDeployer();
        vm.startBroadcast(payer);
        runner_ = address(new WorkspaceRebalancer());
        vm.stopBroadcast();
        VennorTypes.Mandate memory policy = VennorTypes.Mandate({
            initialLower: -1200, initialUpper: 1200, minWidth: 120, maxWidth: 3600, maxCenterDeviation: 1200,
            maxSpotDeviation: 29, minRebalanceInterval: 1, oracleMaxAge: 60, depositClose: _depositClose,
            expiry: _depositClose + 3650 days, maxIdleBps: 5000, minBaseValueBps: 0, maxBaseValueBps: 10000,
            maxActionCostBps: 1, sessionBudgetQuote: 1e15, roundingToleranceQuote: 10
        });
        VennorTypes.PairConfig memory cfg = VennorTypes.PairConfig(factory.manager(), factory.currency0(),
            factory.currency1(), factory.oracle(), 3000, 60, uint160(1) << 96, [runner_, runner_], [policy, policy], 0);
        VennorTypes.Seed memory seed = VennorTypes.Seed(payer, 1 ether, 1 ether);
        VennorTypes.Seed[2] memory seeds = [seed, seed];
        address hook;
        (cfg.salt, hook) = mine(factory, payer, cfg, seeds);
        require(factory.predictPair(cfg, seeds, payer).hook == hook, "Hook prediction mismatch");
        vm.startBroadcast(payer);
        require(IERC20(cfg.currency0).approve(address(factory), 2 ether));
        require(IERC20(cfg.currency1).approve(address(factory), 2 ether));
        VennorTypes.Deployment memory pair = factory.createPair(cfg, seeds);
        vm.stopBroadcast();
        return (runner_, pair.clearinghouse);
    }
}
