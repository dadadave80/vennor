import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { NormalizedReceipt } from "@vennor/sdk";
import { type IndexBlock, type IndexHeader, type IndexSource, ReceiptIndex } from "../src/indexer";
import { hashRecord } from "../src/hash";
import { Database } from "bun:sqlite";

const hash = (s: string) => hashRecord(s);
const vault = "0x0000000000000000000000000000000000000001";
const clearinghouse = "0x0000000000000000000000000000000000000002";
const scope = { chainId: 31337, startBlock: 10n, deploymentHash: hash("10"), confirmations: 2 };
function block(height: number, parentHash = hash(String(height - 1)), salt = ""): IndexBlock {
  return { number: BigInt(height), hash: hash(String(height) + salt), parentHash, transactions: [] };
}
function cancel(b: IndexBlock, nonce: string, tx = 0, logIndex = 0): NormalizedReceipt {
  return {
    schema: "vennor.receipt.v1",
    chainId: "31337",
    blockHash: b.hash,
    blockNumber: String(b.number),
    transactionHash: hash(b.hash + tx),
    transactionIndex: tx,
    kind: "cancellation",
    vaults: [vault],
    events: [{ name: "NonceCancelled", address: clearinghouse, logIndex, args: { vault, nonce } }],
    reconciliation: { status: "reconciled", missing: [] },
    legs: [],
    buildId: hash("build"),
    sourceRevision: "abcd1234",
    clearinghouse,
  } as NormalizedReceipt;
}
function chain(...blocks: IndexBlock[]): IndexSource {
  return {
    head: async () => blocks.at(-1)!.number,
    header: async (n) => {
      const b = blocks.find((x) => x.number === n);
      if (!b) throw Error("no header");
      return b;
    },
    block: async (h) => {
      const b = blocks.find((x) => x.number === h.number && x.hash === h.hash);
      if (!b) throw Error("no block");
      return structuredClone(b);
    },
  };
}
test("indexes duplicate delivery once, includes empty block confirmations, reopens at its durable cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vennor-index-")), file = join(dir, "public.sqlite");
  try {
    const a = block(10), b = block(11);
    const r = cancel(a, "17");
    r.events.push({ ...r.events[0] });
    a.transactions.push(r, r);
    const index = new ReceiptIndex(file, scope);
    await index.sync(chain(a));
    expect(index.receipt(r.transactionHash)?.confirmationStatus).toBe("unconfirmed");
    expect(index.cursor()?.logIndex).toBe(0);
    expect(index.events()).toHaveLength(1);
    index.close();
    const resumed = new ReceiptIndex(file, scope);
    await resumed.sync(chain(a, b));
    await resumed.sync(chain(a, b));
    expect(resumed.cursor()).toEqual({
      chainId: "31337",
      blockNumber: "11",
      blockHash: b.hash,
      transactionIndex: null,
      logIndex: null,
    });
    expect(resumed.request(vault, "17")?.confirmationStatus).toBe("confirmed");
    expect(resumed.vault(vault)?.observedReceipts).toBe(1);
    expect(resumed.receipts()).toHaveLength(1);
    resumed.close();
    expect(() => new ReceiptIndex(file, { ...scope, confirmations: 3 })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("replays a common ancestor and prunes every orphan projection, including when the head shortens", async () => {
  const a = block(10), b = block(11), c = block(12);
  b.transactions.push(cancel(b, "1"));
  c.transactions.push(cancel(c, "2"));
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(a, b, c));
  const replacement = block(11, a.hash, "fork");
  replacement.transactions.push(cancel(replacement, "3"));
  await index.sync(chain(a, replacement));
  expect(index.request(vault, "1")).toBeNull();
  expect(index.request(vault, "2")).toBeNull();
  expect(index.receipt(c.transactions[0].transactionHash)).toBeNull();
  expect(index.requests().map((r) => r.nonce)).toEqual(["3"]);
  expect(index.cursor()?.blockHash).toBe(replacement.hash);
  await index.sync(chain(a));
  expect(index.events()).toEqual([]);
  expect(index.vaults()).toEqual([]);
  index.close();
});
test("a failed replacement or conflicting log leaves the old branch and cursor atomic", async () => {
  const a = block(10), b = block(11);
  b.transactions.push(cancel(b, "1"));
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(a, b));
  const fork = block(11, a.hash, "fork");
  fork.transactions.push(cancel(fork, "7", 0, 0), cancel(fork, "8", 1, 0));
  await expect(index.sync(chain(a, fork))).rejects.toThrow();
  expect(index.cursor()?.blockHash).toBe(b.hash);
  expect(index.request(vault, "1")).not.toBeNull();
  expect(index.request(vault, "7")).toBeNull();
  fork.transactions.pop();
  await index.sync(chain(a, fork));
  expect(index.request(vault, "7")).not.toBeNull();
  const wrongAnchor = block(10, a.parentHash, "wrong");
  await expect(index.sync(chain(wrongAnchor))).rejects.toThrow();
  expect(index.cursor()?.blockHash).toBe(fork.hash);
  index.close();
});
test("reverted and incomplete transaction evidence remains distinct from finality and terminal nonce events", async () => {
  const b = block(10), r = cancel(b, "4"), fragment = cancel(b, "5", 1, 2), reverted = cancel(b, "6", 2, 3);
  fragment.kind = "fragment";
  fragment.reconciliation = { status: "partial", missing: ["terminal-event"] };
  reverted.kind = "reverted";
  reverted.reconciliation = { status: "reverted", missing: [] };
  reverted.events = [];
  b.transactions = [reverted, r, fragment];
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(b));
  expect(index.receipts({ limit: 1, offset: 1 })[0]?.transactionHash).toBe(fragment.transactionHash);
  expect(index.receipt(fragment.transactionHash)?.reconciliation.status).toBe("partial");
  expect(index.requests().map((r) => r.nonce)).toEqual(["4"]);
  expect(index.cursor()?.transactionIndex).toBe(2);
  expect(index.cursor()?.logIndex).toBeNull();
  expect(() => index.receipts({ limit: 10001 })).toThrow();
  index.close();
});

test("interrupted backfill resumes the first missing batch and verifies the deployment identity", async () => {
  const blocks = Array.from({ length: 67 }, (_, i) => block(10 + i)),
    src = chain(...blocks),
    last = blocks.at(-1)!;
  last.transactions.push(cancel(last, "9"));
  const index = new ReceiptIndex(":memory:", { ...scope, clearinghouse, buildId: hash("build") });
  const interrupted: IndexSource = {
    ...src,
    block: async (h) => {
      if (h.number === 75n) throw Error("rpc unavailable");
      return src.block(h);
    },
  };
  await expect(index.sync(interrupted)).rejects.toThrow("rpc unavailable");
  expect(index.cursor()?.blockNumber).toBe("73");
  last.transactions[0].buildId = hash("different");
  await expect(index.sync(src)).rejects.toThrow("receipt-deployment-mismatch");
  expect(index.cursor()?.blockNumber).toBe("73");
  last.transactions[0].buildId = hash("build");
  await index.sync(src);
  expect(index.request(vault, "9")?.blockHash).toBe(last.hash);
  index.close();
});
test("same-block receipt snapshots retain original leg values after an exit and repeated cancellation", async () => {
  const b = block(10),
    settled = cancel(b, "17"),
    exit = cancel(b, "17", 1, 2),
    cancelled = cancel(b, "17", 2, 3);
  settled.kind = "single";
  settled.events = [];
  settled.legs = [{
    vault,
    nonce: "17",
    intentDigest: hash("17"),
    batchId: hash("batch"),
    before0: "10",
    before1: "5",
    after0: "9",
    after1: "6",
    liquidity: "10",
    positionEpoch: "2",
    remainingBudgetQuote: "9",
    lower: -20,
    upper: 20,
    sold: "1",
    matchedSell: "0",
    matchedBuy: "0",
    residualSell: "1",
    residualBuy: "1",
    explicitFeeQuote: "0",
    chargedCostQuote: "0",
  }];
  exit.kind = "lifecycle";
  exit.events = [{
    name: "Redeemed",
    address: vault,
    logIndex: 2,
    args: { amount0: "9", amount1: "6", shares: "10" },
  }];
  b.transactions = [exit, settled, cancelled];
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(b));
  expect(index.receipt(settled.transactionHash)?.legs[0]?.after0).toBe("9");
  expect(index.request(vault, "17")?.intentDigest).toBe(hash("17"));
  expect(index.vault(vault)?.observedReceipts).toBe(3);
  expect(index.events().map((e) => e.name)).toEqual(["NonceCancelled", "Redeemed"]);
  index.close();
});

test("a slow concurrent scanner cannot overwrite a newer writer's committed branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vennor-index-race-")), file = join(dir, "db");
  const first = new ReceiptIndex(file, scope), second = new ReceiptIndex(file, scope);
  try {
    const a = block(10), b = block(11), sibling = block(11, a.hash, "other");
    await first.sync(chain(a));
    let unlocked!: () => void, paused!: () => void;
    const blocker = new Promise<void>((r) => {
        unlocked = r;
      }),
      reading = new Promise<void>((r) => {
        paused = r;
      });
    const src = chain(a, b);
    const slow = first.sync({
      ...src,
      block: async (h) => {
        paused();
        await blocker;
        return src.block(h);
      },
    });
    await reading;
    await second.sync(chain(a, sibling));
    unlocked();
    await expect(slow).rejects.toThrow("index-writer-advanced");
    expect(first.cursor()?.blockHash).toBe(sibling.hash);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a transport object containing raw calldata cannot enter the public receipt store", async () => {
  const a = block(10), r = cancel(a, "18");
  Object.assign(r, { input: "0xdeadbeef" });
  a.transactions.push(r);
  const index = new ReceiptIndex(":memory:", scope);
  await expect(index.sync(chain(a))).rejects.toThrow("unexpected-public-receipt-field");
  expect(index.receipts()).toEqual([]);
  expect(index.cursor()).toBeNull();
  index.close();
});

const hook = "0x0000000000000000000000000000000000002ac8";
function flowReceipt(b: IndexBlock, kind: NormalizedReceipt["kind"], tx: number, logIndex: number): NormalizedReceipt {
  return { ...cancel(b, "0", tx, logIndex), kind, events: [] };
}
function opened(b: IndexBlock, nonce: string, flowId: string, tx = 0, logIndex = 0) {
  const r = flowReceipt(b, "flow-open", tx, logIndex);
  r.events = [
    { name: "FlowOpened", address: vault, logIndex, args: { flowId, sellToken0: true, amount: "5" } },
    { name: "OrderPosted", address: hook, logIndex: logIndex + 1, args: { vault, sellToken0: true } },
    { name: "FlowOpened", address: clearinghouse, logIndex: logIndex + 2, args: { flowId, vault, nonce, priceWad: "2" } },
  ];
  return r;
}
function resumed(b: IndexBlock, nonce: string, flowId: string, digest: string, tx = 0, logIndex = 0) {
  const r = flowReceipt(b, "single", tx, logIndex);
  r.events = [{ name: "FlowClosed", address: vault, logIndex, args: { flowId, sold: "2", bought: "5", lossQuote: "0" } }];
  r.legs = [{
    vault,
    nonce,
    intentDigest: digest as `0x${string}`,
    batchId: hash("batch"),
    before0: "10",
    before1: "5",
    after0: "7",
    after1: "11",
    liquidity: "10",
    positionEpoch: "2",
    remainingBudgetQuote: "9",
    lower: -20,
    upper: 20,
    sold: "3",
    matchedSell: "0",
    matchedBuy: "0",
    residualSell: "3",
    residualBuy: "6",
    explicitFeeQuote: "0",
    chargedCostQuote: "1",
    flowSell: "2",
    flowBuy: "5",
  }];
  return r;
}
function closed(b: IndexBlock, flowId: string, kind: NormalizedReceipt["kind"] = "flow-close", tx = 0, logIndex = 0) {
  const r = flowReceipt(b, kind, tx, logIndex);
  r.events = [
    { name: "OrderCleared", address: hook, logIndex, args: { vault } },
    { name: "FlowClosed", address: vault, logIndex: logIndex + 1, args: { flowId, sold: "0", bought: "0", lossQuote: "0" } },
  ];
  if (kind === "lifecycle") {
    r.events.push({ name: "Redeemed", address: vault, logIndex: logIndex + 2, args: { shares: "1" } });
  }
  return r;
}

test("an opened flow is indexed as flow-open, then settled or closed, and a settlement block reorg reopens it", async () => {
  const flowId = hash("flow-21"), digest = hash("intent-21");
  const a = block(10), b = block(11), c = block(12), d = block(13);
  b.transactions.push(opened(b, "21", flowId));
  c.transactions.push(resumed(c, "21", flowId, digest));
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(a, b));
  expect(index.request(vault, "21")).toMatchObject({ status: "flow-open", intentDigest: flowId, blockNumber: "11" });
  await index.sync(chain(a, b, c, d));
  expect(index.request(vault, "21")).toMatchObject({ status: "settled", intentDigest: digest, blockNumber: "12" });
  expect(index.requests().map((r) => [r.nonce, r.status])).toEqual([["21", "settled"]]);
  await index.sync(chain(a, b, block(12, b.hash, "fork")));
  expect(index.request(vault, "21")).toMatchObject({ status: "flow-open", intentDigest: flowId });
  await index.sync(chain(a, block(11, a.hash, "fork")));
  expect(index.request(vault, "21")).toBeNull();
  index.close();
});

test("a flow closed by its curator or by an exit ends closed; a settlement of a nonce opened for another flow halts sync", async () => {
  for (const kind of ["flow-close", "lifecycle"] as const) {
    const a = block(10), b = block(11);
    a.transactions.push(opened(a, "4", hash("flow-4")));
    b.transactions.push(closed(b, hash("flow-4"), kind));
    const index = new ReceiptIndex(":memory:", scope);
    await index.sync(chain(a, b));
    expect(index.request(vault, "4")).toMatchObject({ status: "closed", intentDigest: hash("flow-4") });
    index.close();
  }
  const a = block(10), b = block(11);
  a.transactions.push(opened(a, "5", hash("flow-5")));
  b.transactions.push(resumed(b, "5", hash("other-flow"), hash("intent-5")));
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(a));
  await expect(index.sync(chain(a, b))).rejects.toThrow("flow-digest-mismatch");
  expect(index.request(vault, "5")).toMatchObject({ status: "flow-open" });
  expect(index.cursor()?.blockNumber).toBe("10");
  index.close();
});

test("a fill inside a stranger's router transaction is stored as an event and never freezes sync", async () => {
  const a = block(10), fill = flowReceipt(a, "flow-fill", 0, 0);
  fill.events = [{ name: "OrderFilled", address: hook, logIndex: 0, args: { vault, sold: "1", bought: "2" } }];
  a.transactions.push(fill);
  const index = new ReceiptIndex(":memory:", scope);
  await index.sync(chain(a, block(11)));
  expect(index.receipt(fill.transactionHash)?.kind).toBe("flow-fill");
  expect(index.events().map((e) => e.name)).toEqual(["OrderFilled"]);
  expect(index.requests()).toEqual([]);
  expect(index.vault(vault)?.lastActivity).toBe("flow-fill");
  index.close();
});

test("an index written under the previous scope version refuses to open", () => {
  const dir = mkdtempSync(join(tmpdir(), "vennor-index-v1-")), file = join(dir, "public.sqlite");
  try {
    const old = new Database(file);
    old.exec("CREATE TABLE receipt_index_scope(id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL)");
    old.query("INSERT INTO receipt_index_scope(id,config) VALUES(1,?)").run(
      hashRecord({ version: 1, ...scope, startBlock: String(scope.startBlock) }),
    );
    old.close();
    expect(() => new ReceiptIndex(file, scope)).toThrow("index-scope-changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
