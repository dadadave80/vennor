import { erc20Abi, getAbiItem, parseAbi } from "viem";
import { externalSolverTypes, pairClearinghouseAbi, referenceOracleAbi, strategyVaultAbi, vennorHookAbi } from "@vennor/sdk";
import { workspaceDeployment } from "@/lib/deployment";

export const dynamic = "force-dynamic";

// Publish the deployed contract shapes alongside the versioned solver messages.
export async function GET() {
  try {
    return await protocol();
  } catch {
    return Response.json(
      { error: "The solver protocol could not be loaded. Try again shortly." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}

async function protocol() {
  const { manifest, environment, publicNetwork } = await workspaceDeployment();
  const { chainId, clearinghouse, blockHash, currencies, decimals, poolId, manager, oracle, hook, vaults } = manifest;
  const intent = getAbiItem({ abi: pairClearinghouseAbi, name: "hashIntent" }).inputs[0].components;
  return Response.json({
    version: 1, environment, publicNetwork, chainId, clearinghouse, deploymentBlockHash: blockHash,
    poolId, manager, oracle, hook, currencies, decimals,
    vaults: vaults.map(({ vault, curator, policyHash }) => ({ vault, curator, policyHash })),
    domains: {
      exchange: { name: "Vennor Solver RFQ", version: "1", chainId, verifyingContract: clearinghouse },
      settlement: { name: "VennorClearinghouse", version: "1", chainId, verifyingContract: clearinghouse },
    },
    types: { ...externalSolverTypes, Intent: intent.map(({ name, type }) => ({ name, type })) },
    schemas: { request: "vennor-rfq/1", quote: "vennor-quote/1", award: "vennor-award/1" },
    endpoints: {
      relayStatus: "/api/solver-rfqs", createInvite: "POST /api/solver-rfqs",
      invite: "GET /api/solver-rfqs/{id}", submitQuote: "POST /api/solver-rfqs/{id}",
      integrationGuide: "/solver-integration.md", recording: "/replay/solver",
    },
    abi: {
      clearinghouse: pairClearinghouseAbi.filter(item => "name" in item && [
        "eip712Domain", "executeSingle", "hashIntent", "hashFlowIntent", "nonceUsed",
        "SingleSettled", "FlowSettled", "VaultSettled",
      ].includes(item.name)),
      vault: strategyVaultAbi.filter(item => "name" in item && [
        "curator", "flow", "sessionFlow", "position", "positionEpoch", "phase", "totalAssets",
        "policyHash", "mandate", "managementPaused", "remainingBudgetQuote", "lastRebalanceAt",
        "SessionFinished", "FlowClosed",
      ].includes(item.name)),
      hook: vennorHookAbi.filter(item => "name" in item && ["vaults", "mark", "orders", "read", "OrderFilled"].includes(item.name)),
      manager: parseAbi([
        "function balanceOf(address owner, uint256 id) view returns (uint256)",
        "function allowance(address owner, address spender, uint256 id) view returns (uint256)",
      ]),
      oracle: referenceOracleAbi.filter(item => "name" in item && item.name === "read"),
      token: erc20Abi.filter(item => ["allowance", "balanceOf", "approve", "Transfer"].includes(item.name)),
    },
  }, { headers: { "cache-control": "no-store" } });
}
