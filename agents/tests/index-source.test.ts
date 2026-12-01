import { expect, test } from "bun:test";
import { encodeEventTopics, type Hash, type PublicClient, type TransactionReceipt } from "viem";
import { pairClearinghouseAbi, validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/31337/seeded-pair.json";
import { RpcIndexSource } from "../src/index-source";
import { hashRecord } from "../src/hash";
import { ReceiptIndex } from "../src/indexer";
import { encodeAbiParameters } from "viem";
import { vennorHookAbi } from "@vennor/sdk";

function fixture() {
  const parsed = validateDeploymentManifest(manifest);
  if (!parsed.ok) throw Error("invalid-test-manifest");
  const m = parsed.value;
  const h = { number: 50n, hash: hashRecord("block-50"), parentHash: hashRecord("block-49") };
  const d: VerifiedDeployment = {
    ...m,
    blockNumber: h.number,
    verifiedBlockHash: h.hash,
    domain: {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(m.chainId),
      verifyingContract: m.clearinghouse,
    },
  };
  const txs = [m.currencies[0], m.clearinghouse, m.currencies[1]].map((to, i) => ({
    hash: hashRecord(["tx", i]),
    from: m.vaults[0].curator,
    to,
    input: "0x" as const,
    transactionIndex: i,
    blockNumber: h.number,
    blockHash: h.hash,
  }));
  const receipt = (index: number) => {
    const tx = txs[index]!;
    return {
      status: index === 1 ? "reverted" : "success",
      transactionHash: tx.hash,
      transactionIndex: index,
      from: tx.from,
      to: tx.to,
      blockHash: h.hash,
      blockNumber: h.number,
      logs: [] as TransactionReceipt["logs"],
    };
  };
  const receipts = txs.map((_, i) => receipt(i));
  const topics = encodeEventTopics({
    abi: pairClearinghouseAbi,
    eventName: "NonceCancelled",
    args: { vault: m.vaults[0].vault, nonce: 257n },
  }) as [Hash, Hash, Hash];
  const log = {
    topics,
    data: "0x" as const,
    address: m.clearinghouse,
    removed: false,
    transactionHash: txs[0].hash,
    transactionIndex: 0,
    blockHash: h.hash,
    blockNumber: h.number,
    logIndex: 0,
  };
  receipts[0].logs = [log, { ...log }];
  const controls = { chainId: m.chainId, canonical: h.hash, anchor: m.blockHash };
  const readHashes: Hash[] = [];
  const client = {
    getChainId: async () => controls.chainId,
    getBlock: async (
      args: { blockHash?: Hash; blockNumber?: bigint; blockTag?: string; includeTransactions?: boolean },
    ) => {
      if (args.includeTransactions) return { ...h, transactions: txs };
      if (args.blockHash === m.blockHash) return { number: 49n, hash: m.blockHash };
      if (args.blockNumber === 49n) return { number: 49n, hash: controls.anchor };
      return { ...h, hash: controls.canonical };
    },
    getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
      readHashes.push(hash);
      return receipts[txs.findIndex((t) => t.hash === hash)];
    },
  } as unknown as PublicClient;
  return {
    source: new RpcIndexSource(client, d, manifest.sourceRevision),
    controls,
    h,
    readHashes,
    txs,
    receipts,
  };
}

test("RPC indexes indirect events and direct reverts, deduplicates logs and preserves transaction identity", async () => {
  const { source, h, readHashes, txs } = fixture();
  expect(await source.head()).toBe(50n);
  expect(await source.header(50n)).toEqual(h);
  const block = await source.block(h);
  expect(block.transactions.map((r) => r.kind)).toEqual(["cancellation", "reverted"]);
  expect(block.transactions[0].events).toHaveLength(1);
  expect(readHashes).toEqual(txs.map((tx) => tx.hash));
});

test("a competing canonical block or replacement of the verified deployment anchor invalidates the read", async () => {
  const { source, h, controls } = fixture();
  controls.anchor = hashRecord("changed anchor");
  await expect(source.head()).rejects.toThrow("index-deployment-anchor-mismatch");
  controls.canonical = hashRecord("reorg");
  await expect(source.block(h)).rejects.toThrow("index-block-reorganized");
  controls.chainId = 1;
  await expect(source.head()).rejects.toThrow("index-chain-mismatch");
});

test("a receipt moved to another transaction or conflicting duplicate logs invalidates the whole block", async () => {
  const moved = fixture();
  moved.receipts[0].transactionIndex = 1;
  await expect(moved.source.block(moved.h)).rejects.toThrow("index-transaction-mismatch");
  const conflicted = fixture();
  conflicted.receipts[0].logs[1].data = "0x01";
  await expect(conflicted.source.block(conflicted.h)).rejects.toThrow("index-log-order");
});

test("a fill in a stranger's router transaction normalizes as flow-fill and indexes without stalling sync", async () => {
  const f = fixture(), m = validateDeploymentManifest(manifest);
  if (!m.ok) throw Error("invalid-test-manifest");
  const router = "0x00000000000000000000000000000000000f1111" as const;
  f.txs[2].to = router;
  f.receipts[2].to = router;
  f.receipts[2].logs = [{
    ...f.receipts[0].logs[0],
    address: m.value.hook,
    topics: encodeEventTopics({
      abi: vennorHookAbi,
      eventName: "OrderFilled",
      args: { vault: m.value.vaults[0].vault },
    }) as [Hash, Hash],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [3n, 7n]),
    transactionHash: f.txs[2].hash,
    transactionIndex: 2,
    logIndex: 1,
  }];
  const block = await f.source.block(f.h);
  expect(block.transactions.map((r) => r.kind)).toEqual(["cancellation", "reverted", "flow-fill"]);
  expect(block.transactions[2].events).toEqual([{
    name: "OrderFilled",
    address: m.value.hook,
    logIndex: 1,
    args: { vault: m.value.vaults[0].vault, sold: "3", bought: "7" },
  }]);
  const index = new ReceiptIndex(":memory:", {
    chainId: m.value.chainId,
    startBlock: f.h.number,
    deploymentHash: f.h.hash,
    confirmations: 1,
  });
  await index.sync({ head: async () => f.h.number, header: async () => f.h, block: async () => block });
  expect(index.receipt(f.txs[2].hash)?.kind).toBe("flow-fill");
  expect(index.requests().map((r) => [r.nonce, r.status])).toEqual([["257", "cancelled"]]);
  index.close();
});
