import { readFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { referenceOracleAbi, strategyVaultAbi } from "../src/abi";
import { previewIntent } from "../src/preview";
import { simulateSettlement } from "../src/simulation";
import type { Intent } from "../src/intent";
import { verifyDeployment } from "../src/deployment";

const [rpc, file] = process.argv.slice(2);
if (!rpc || !file) throw new Error("Expected an RPC URL and deployment manifest file");
const client = createPublicClient({ transport: http(rpc) });
const result = await verifyDeployment(client, JSON.parse(await readFile(file, "utf8")));
if (!result.ok) throw new Error(JSON.stringify(result.errors));
console.log(
  "SDK verified deployment",
  result.value.clearinghouse,
  "at block",
  result.value.blockNumber.toString(),
  result.value.verifiedBlockHash,
);

const deployment = result.value;
const first = deployment.vaults[0];
const [epoch, reference, block] = await Promise.all([
  client.readContract({
    address: first.vault,
    abi: strategyVaultAbi,
    functionName: "positionEpoch",
    blockNumber: deployment.blockNumber,
  }),
  client.readContract({
    address: deployment.oracle,
    abi: referenceOracleAbi,
    functionName: "read",
    blockNumber: deployment.blockNumber,
  }),
  client.getBlock({ blockNumber: deployment.blockNumber }),
]);
const intent: Intent = {
  vault: first.vault,
  policyHash: first.policyHash,
  poolId: deployment.poolId,
  positionEpoch: epoch.toString(),
  nonce: "1",
  validAfter: block.timestamp.toString(),
  deadline: first.policy.expiry,
  lower: first.policy.initialLower,
  upper: first.policy.initialUpper,
  sellToken0: true,
  sellAmount: "0",
  minBuyAmount: "0",
  minLiquidity: "1",
  maxActionCostQuote: "0",
  maxExplicitFeeQuote: "0",
  minPriceWad: reference[0].toString(),
  maxPriceWad: reference[0].toString(),
};
const preview = await previewIntent(client, deployment, intent);
console.log("Seeded vault SDK and clearinghouse intent digest", preview.digest);
const unsigned = await simulateSettlement(client, deployment, {
  mode: "single",
  leg: { intent, signature: "0x" },
  plan: { residualBuy: 0n, feeQuote: 0n },
}, first.curator);
if (unsigned.ok || unsigned.errors[0]?.detail !== "InvalidSignature") {
  throw Error(
    "Expected the unsigned local simulation to reject with InvalidSignature: " + JSON.stringify(unsigned),
  );
}
console.log("Unsigned standalone simulation rejected with InvalidSignature");
