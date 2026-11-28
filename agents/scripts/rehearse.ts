// Run only inside scripts/rehearse_deployment.py's disposable fixture chain.
import { createPublicClient, createTestClient, createWalletClient, type Hash, http, parseAbi } from "viem";
import { foundry } from "viem/chains";
import {
  pairClearinghouseAbi,
  readSettlementReceipt,
  simulateSettlement,
  strategyVaultAbi,
  toRuntimeIntent,
  verifyDeployment,
} from "@vennor/sdk";
import { VaultReader } from "../src/chain";
import { configHashFor, decide } from "../src/manager";
import { AgentStore } from "../src/store";
import { BoundedSigner } from "../src/signer";
import { hashRecord } from "../src/hash";
import {
  approvalTypedData,
  CuratorApprovalAuthority,
  eoaCustody,
  type StrategyApproval,
} from "../src/custody";

const [url, file] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error("local Anvil required");
const client = createPublicClient({ cacheTime: 0, chain: foundry, transport: http(url) });
const wallet = createWalletClient({ chain: foundry, transport: http(url) });
if (
  await client.getChainId() !== 31337 ||
  !(await client.request({ method: "web3_clientVersion" })).toLowerCase().includes("anvil")
) throw Error("local Anvil required");
const manifest = await Bun.file(file).json();
const selected = await verifyDeployment(client, manifest);
if (!selected.ok) throw Error(JSON.stringify(selected.errors));
const d = selected.value;
const accounts = await wallet.getAddresses();
const [fund, curator] = accounts;
const solver = accounts[5];
const vault = d.vaults[0];
if (curator.toLowerCase() !== vault.curator.toLowerCase()) throw Error("wrong demo custody");
const testClient = createTestClient({ chain: foundry, mode: "anvil", transport: http(url) });
const tokenAbi = parseAbi([
  "function mint(address,uint256)",
  "function approve(address,uint256) returns(bool)",
]);
async function mined(tx: Promise<Hash>) {
  const receipt = await client.waitForTransactionReceipt({ hash: await tx });
  if (receipt.status !== "success") throw Error("local transaction reverted at block " + receipt.blockNumber);
  return receipt;
}
await mined(
  wallet.writeContract({
    gas: 8_000_000n,
    account: fund,
    address: d.currencies[1],
    abi: tokenAbi,
    functionName: "mint",
    args: [solver, 10000n * 10n ** 6n],
  }),
);
await mined(
  wallet.writeContract({
    gas: 8_000_000n,
    account: solver,
    address: d.currencies[1],
    abi: tokenAbi,
    functionName: "approve",
    args: [d.clearinghouse, 10000n * 10n ** 6n],
  }),
);
await testClient.setNextBlockTimestamp({ timestamp: BigInt(vault.policy.depositClose) + 1n });
await testClient.mine({ blocks: 1 });
await mined(
  wallet.writeContract({
    gas: 8_000_000n,
    account: fund,
    address: vault.vault,
    abi: strategyVaultAbi,
    functionName: "activate",
    args: [1n],
  }),
);
await testClient.setNextBlockTimestamp({ timestamp: (await client.getBlock()).timestamp + 65n });
await testClient.mine({ blocks: 1 });

const chain = new VaultReader(client, manifest, {
  input: "operator-authorized-agent",
  execution: "local-canonical",
});
const s = await chain.snapshot(vault.vault);
const approvalId = hashRecord({ demo: "local curator approval", curator: vault.curator, vault: vault.vault });
const control = { id: approvalId, curator: vault.curator, vault: vault.vault, chainId: d.chainId };
const fields = {
  strategyId: "inventory-target",
  pluginVersion: "1",
  vault: vault.vault,
  policyHash: vault.policyHash,
  maxMatchWaitMs: "10000",
  validForSeconds: "600",
  maxActionCostQuote: "10000000",
  maxExplicitFeeQuote: "10000",
  minLiquidity: "1",
  maxSlippageBps: "20",
  priceBandBps: "0",
  targetBaseBps: "4500",
  toleranceBps: "100",
  maxSellToken0: "1000000000000000000",
  maxSellToken1: "2000000000",
  authority: { pathOrUri: "local-operator://approvals/" + approvalId, sha256: hashRecord(control).slice(2) },
} as const;
const config = { ...fields, configHash: configHashFor(fields) };
const approval: StrategyApproval = {
  id: approvalId,
  curator: vault.curator,
  vault: vault.vault,
  configHash: config.configHash,
  notBefore: s.market.block.timestamp,
  expiresAt: vault.policy.expiry,
  action: "authorize-rebalance",
};
const signature = await wallet.signTypedData({ ...approvalTypedData(d.domain, approval), account: curator });
let revoked = false;
const authority = new CuratorApprovalAuthority(
  client,
  d.domain,
  async (key) => key === config.configHash ? { approval, config, signature, revoked } : null,
);
const store = new AgentStore(":memory:");
try {
  const scope = { chainId: String(d.chainId), clearinghouse: d.clearinghouse, vault: vault.vault };
  const decision = store.plan(scope, config.configHash, (n) => decide(s, config, n));
  if (!decision.intent) throw Error("demo held: " + decision.reasons.join(", "));
  const signer = new BoundedSigner({
    store,
    chain,
    authority,
    custody: eoaCustody(wallet, curator),
    nowSeconds: async () => (await client.getBlock()).timestamp,
  });
  const signed = await signer.authorize(decision, s);
  const expected = await chain.preflight(decision.intent, s);
  const leg = { intent: decision.intent, signature: signed.signature };
  const plan = {
    residualBuy: BigInt(leg.intent.minBuyAmount),
    feeQuote: BigInt(leg.intent.maxExplicitFeeQuote),
  };
  const latest = await verifyDeployment(client, manifest);
  if (!latest.ok) throw Error("local deployment drift");
  const simulated = await simulateSettlement(client, latest.value, { mode: "single", leg, plan }, solver);
  if (!simulated.ok) throw Error(JSON.stringify(simulated.errors));
  const receipt = await mined(
    wallet.writeContract({
      gas: 8_000_000n,
      account: solver,
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "executeSingle",
      args: [toRuntimeIntent(leg.intent), leg.signature, plan],
    }),
  );
  const settled = await readSettlementReceipt(client, d, receipt.transactionHash);
  if (!settled.ok) throw Error(JSON.stringify(settled.errors));
  const actual = settled.value.legs[0];
  if (
    actual.sold !== BigInt(expected.sold) || actual.residualBuy !== BigInt(expected.boughtGross) ||
    actual.explicitFeeQuote !== BigInt(expected.feeQuote) ||
    actual.liquidity !== BigInt(expected.liquidity) ||
    actual.chargedCostQuote !== BigInt(expected.chargedCostQuote) ||
    actual.after0 !== BigInt(expected.assetsAfter.token0) ||
    actual.after1 !== BigInt(expected.assetsAfter.token1)
  ) {
    throw Error("preflight diverged from settlement");
  }
  revoked = true;
  let denied = false;
  try {
    await signer.authorize(decision, s);
  } catch {
    denied = true;
  }
  if (!denied) throw Error("revocation not respected");
  if (await authority.resolve(decision) !== null) throw Error("revoked grant still available");
  const evidenceFile = file.replace(/(\.json)?$/, ".agents.json");
  await Bun.write(
    evidenceFile,
    JSON.stringify(
      {
        environment: "local Anvil, controlled tokens and oracle, disposable curator and solver",
        sourceRevision: manifest.sourceRevision,
        chainId: d.chainId,
        clearinghouse: d.clearinghouse,
        vault: vault.vault,
        strategy: config.strategyId,
        configHash: config.configHash,
        decisionHash: hashRecord(decision),
        digest: signed.digest,
        decisionBlock: s.market.block,
        receiptBlockHash: receipt.blockHash,
        transactionHash: receipt.transactionHash,
        transactionStatus: receipt.status,
        mode: settled.value.mode,
        actual: {
          sold: String(actual.sold),
          boughtGross: String(actual.residualBuy),
          feeQuote: String(actual.explicitFeeQuote),
          chargedCostQuote: String(actual.chargedCostQuote),
          liquidity: String(actual.liquidity),
          assetsAfter: { token0: String(actual.after0), token1: String(actual.after1) },
        },
        preflight: expected,
        revokedApprovalLookup: "denied",
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Local curator grant verified; revoked retry denied. Mined standalone settlement matched both asset balances, liquidity and charged cost:",
    actual.chargedCostQuote.toString(),
    "token1 atoms.",
  );
} finally {
  store.close();
}
