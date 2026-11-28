import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, http, TransactionNotFoundError } from "viem";
import { verifyDeployment } from "@vennor/sdk";
import { RpcIndexSource } from "../src/index-source";
import { ReceiptIndex } from "../src/indexer";
import { receiptHandler, serveReceipts } from "../src/server";
import { RequestDirectory } from "../src/store";

const [rpc, manifestPath, database, operatorStore] = process.argv.slice(2);
if (!rpc || !manifestPath || !database || process.argv.length > 6) {
  throw Error(
    "Usage: bun agents/scripts/serve-receipts.ts RPC_URL DEPLOYMENT_JSON INDEX_SQLITE [OPERATOR_SQLITE]",
  );
}
const confirmations = Number(process.env.VENNOR_INDEX_CONFIRMATIONS ?? 2);
const port = Number(process.env.VENNOR_RECEIPT_PORT ?? 8787);
if (
  !Number.isSafeInteger(confirmations) || confirmations < 1 || !Number.isInteger(port) || port < 1 ||
  port > 65535
) throw Error("Invalid confirmation depth or port");
const client = createPublicClient({ transport: http(rpc, { timeout: 10000 }), cacheTime: 0 });
const manifest = await Bun.file(manifestPath).json();
if (typeof manifest.sourceRevision !== "string" || !/^[a-f0-9]{40}$/.test(manifest.sourceRevision)) {
  throw Error("Missing source revision");
}
const verified = await verifyDeployment(client, manifest);
if (!verified.ok) throw Error("Deployment verification failed: " + JSON.stringify(verified.errors));
const deployment = verified.value;
const anchor = await client.getBlock({ blockHash: deployment.blockHash });
const source = new RpcIndexSource(client, deployment, manifest.sourceRevision);
const index = new ReceiptIndex(database, {
  chainId: deployment.chainId,
  deploymentHash: deployment.blockHash,
  clearinghouse: deployment.clearinghouse,
  buildId: deployment.buildId,
  sourceRevision: manifest.sourceRevision,
  startBlock: anchor.number,
  confirmations,
});
const directory = operatorStore
  ? new RequestDirectory(operatorStore, deployment.chainId, deployment.clearinghouse, [
    deployment.vaults[0].vault,
    deployment.vaults[1].vault,
  ])
  : undefined;
const stop = new AbortController();
const shutdown = () => stop.abort();
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
let server: ReturnType<typeof serveReceipts> | undefined;
try {
  await index.sync(source);
  let state = "synced";
  const targets = new Set(
    [deployment.clearinghouse, ...deployment.vaults.map((v) => v.vault)].map((a) => a.toLowerCase()),
  );
  server = serveReceipts(
    receiptHandler(deployment, manifest.sourceRevision, index, directory, () => state, async (hash) => {
      try {
        const tx = await client.getTransaction({ hash });
        if (!tx.to || !targets.has(tx.to.toLowerCase())) return null;
        if (!tx.blockHash) return "pending";
        const tip = index.cursor();
        return tip && tx.blockNumber > BigInt(tip.blockNumber) ? "awaiting-index" : null;
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return null;
        throw error;
      }
    }),
    port,
  );
  console.log("Reading indexed Vennor receipts at " + server.url + "v1/receipts");
  while (!stop.signal.aborted) {
    try {
      await sleep(2000, undefined, { signal: stop.signal });
    } catch (error) {
      if (stop.signal.aborted) break;
      throw error;
    }
    state = "syncing";
    try {
      await index.sync(source);
      state = "synced";
    } catch {
      state = "stale";
      console.error("Index synchronization failed. Serving the last indexed cursor.");
    }
  }
} finally {
  await server?.stop(true);
  directory?.close();
  index.close();
}
