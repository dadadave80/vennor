import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { NormalizedReceipt } from "@vennor/sdk";
import { type IndexBlock, type IndexHeader, type IndexSource, ReceiptIndex } from "../src/indexer";
import { hashRecord } from "../src/hash";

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
