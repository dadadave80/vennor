import {
  pairClearinghouseAbi,
  readSettlementReceipt,
  simulateSettlement,
  toRuntimeIntent,
  verifyDeployment,
} from "@vennor/sdk";
import { hashRecord } from "../src/hash";
import { localContext } from "./local-context";

const [url, file] = process.argv.slice(2);
const { client, wallet, manifest, solver, store, chain, d, mined, authorizeInventory } = await localContext(
  url,
  file,
);
const vault = d.vaults[0];
try {
  const { decision, signed, s, config, authority, signer, revoke } = await authorizeInventory(0);
  if (!decision.intent) throw Error("missing local intent");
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
  revoke();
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
