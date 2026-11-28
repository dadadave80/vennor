// Read mined evidence from the private Anvil rehearsal, including a later LP exit in the same block.
import { createPublicClient, createTestClient, type Hash, http } from "viem";
import { foundry } from "viem/chains";
import { strategyVaultAbi, verifyDeployment } from "@vennor/sdk";
import { RpcIndexSource } from "../src/index-source";
import { ReceiptIndex } from "../src/indexer";
import { receiptHandler, serveReceipts } from "../src/server";
import assert from "node:assert/strict";

const [url, file] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error("isolated Anvil required");
const client = createPublicClient({ chain: foundry, transport: http(url), cacheTime: 0 });
assert.equal(await client.getChainId(), 31337);
assert.match(await client.request({ method: "web3_clientVersion" }), /anvil/i);
const manifest = await Bun.file(file).json();
const verified = await verifyDeployment(client, manifest);
if (!verified.ok) throw Error("unverified local deployment");
const d = verified.value;
const route = await Bun.file(file.replace(/(\.json)?$/, ".rfq.json")).json();
const anchor = await client.getBlock({ blockHash: d.blockHash });
const index = new ReceiptIndex(":memory:", {
  chainId: d.chainId,
  deploymentHash: d.blockHash,
  clearinghouse: d.clearinghouse,
  buildId: d.buildId,
  sourceRevision: manifest.sourceRevision,
  startBlock: anchor.number,
  confirmations: 2,
});
const source = new RpcIndexSource(client, d, manifest.sourceRevision);
const server = serveReceipts(receiptHandler(d, manifest.sourceRevision, index), 0);
async function served(path: string) {
  const response = await fetch(new URL("v1/" + path, server.url));
  assert.equal(response.status, 200);
  return (await response.json()).data;
}
try {
  await index.sync(source);
  const hash: Hash = route.externalFill.transactionHash;
  assert.equal(index.receipt(hash)?.confirmationStatus, "unconfirmed");
  await createTestClient({ chain: foundry, mode: "anvil", transport: http(url) }).mine({ blocks: 2 });
  await index.sync(source);
  const cursor = index.cursor();
  const receipts = index.receipts({ limit: 100, offset: 0 });
  await index.sync(source);
  assert.deepEqual(index.cursor(), cursor);
  assert.deepEqual(index.receipts({ limit: 100, offset: 0 }), receipts);
  const pair = await served("receipts/" + route.pair.transactionHash);
  const single = await served("receipts/" + hash);
  const fallback = await served("receipts/" + route.single.transactionHash);
  const exit = await served("receipts/" + route.sameBlockExitHash);
  const cancellation = await served("receipts/" + route.cancellationHash);
  for (const [r, kind] of [[pair, "paired"], [single, "single"], [fallback, "single"]]) {
    assert.equal(r.kind, kind);
    assert.equal(r.reconciliation.status, "reconciled", JSON.stringify(r.reconciliation));
    assert.equal(r.confirmationStatus, "confirmed");
    assert.equal(r.sourceRevision, manifest.sourceRevision);
    assert.equal(r.buildId, d.buildId);
    for (const leg of r.legs) {
      assert.ok(
        leg.intentDigest && leg.positionEpoch && leg.remainingBudgetQuote && leg.lower !== null &&
          leg.upper !== null,
      );
      const disposition = await served("requests/" + leg.vault + "/" + leg.nonce);
      assert.equal(disposition.status, "settled");
      assert.equal(disposition.intentDigest, leg.intentDigest);
    }
  }
  const cancelEvent = cancellation.events.find((e: { name: string }) => e.name === "NonceCancelled");
  assert.ok(cancelEvent);
  assert.equal(
    (await served("requests/" + cancelEvent.args.vault + "/" + cancelEvent.args.nonce)).status,
    "cancelled",
  );
  assert.equal(exit.blockHash, single.blockHash);
  assert.ok(exit.transactionIndex > single.transactionIndex);
  assert.ok(exit.events.some((e: { name: string }) => e.name === "Redeemed"));
  const leg = single.legs[0];
  const endState = await client.readContract({
    address: leg.vault,
    abi: strategyVaultAbi,
    functionName: "totalAssets",
    blockHash: single.blockHash,
    requireCanonical: true,
  });
  assert.ok(BigInt(leg.after0) > endState[0] && BigInt(leg.after1) > endState[1]);
  assert.equal((await served("vaults")).length, 2);
  assert.equal((await served("deployment")).anchorHash, d.blockHash);
  const evidence = {
    environment: manifest.environment,
    sourceRevision: manifest.sourceRevision,
    sourceDirty: manifest.sourceDirty,
    sourceTreeSha256: manifest.sourceTreeSha256,
    anchorHash: d.blockHash,
    cursor,
    pair,
    fallback,
    single,
    exit,
    cancellation,
    endOfBlockAssets: { vault: leg.vault, token0: String(endState[0]), token1: String(endState[1]) },
  };
  await Bun.write(
    file.replace(/(\.json)?$/, ".index.json"),
    JSON.stringify(evidence, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n",
  );
  console.log(
    "Served confirmed paired and single receipts. The earlier settlement retained its own balances after a same-block exit.",
  );
} finally {
  await server.stop(true);
  index.close();
}
