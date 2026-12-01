import { Database } from "bun:sqlite";
import { type Address, type Hash, isAddress, isHash, isUint, type NormalizedReceipt } from "@vennor/sdk";
import { hashRecord } from "./hash";

export interface IndexHeader {
  number: bigint;
  hash: Hash;
  parentHash: Hash;
}
export type IndexedTransaction = NormalizedReceipt;
export interface IndexBlock extends IndexHeader {
  transactions: IndexedTransaction[];
}
export interface IndexSource {
  head(): Promise<bigint>;
  header(number: bigint): Promise<IndexHeader>;
  /** All relevant transactions and their transaction-local evidence, including reverted protocol calls. */
  block(header: IndexHeader): Promise<IndexBlock>;
}
export interface IndexScope {
  chainId: number;
  startBlock: bigint;
  deploymentHash: Hash;
  clearinghouse?: Address;
  buildId?: Hash;
  sourceRevision?: string;
  confirmations: number;
}
export interface IndexPage {
  limit?: number;
  offset?: number;
}
type Row = { height: number; hash: Hash; tx: Hash; txi: number };
type Tip = { height: number; hash: Hash };
type Event = NormalizedReceipt["events"][number];
type RequestStatus = "settled" | "cancelled" | "flow-open" | "closed";
type NonceRow = Row & { vault: Address; nonce: string; digest: Hash | null; status: RequestStatus };
type VaultRow = Row & { vault: Address; observations: number; kind: NormalizedReceipt["kind"] };

function height(n: bigint) {
  if (typeof n !== "bigint" || n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER - 1)) {
    throw Error("unsupported-block-height");
  }
  return Number(n);
}
function pos(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function page(p: IndexPage): [number, number] {
  const { limit = 100, offset = 0 } = p;
  if (!pos(limit) || limit < 1 || limit > 500 || !pos(offset)) throw Error("invalid-index-page");
  return [limit, offset];
}
function checkHeader(h: IndexHeader, n: number) {
  if (height(h.number) !== n || !isHash(h.hash) || !isHash(h.parentHash)) throw Error("invalid-block-header");
}
// The public DB accepts only this receipt version; spreading a transport object can carry signed calldata.
const receiptFields = new Set([
  "schema",
  "chainId",
  "blockNumber",
  "blockHash",
  "transactionHash",
  "transactionIndex",
  "kind",
  "vaults",
  "events",
  "legs",
  "buildId",
  "sourceRevision",
  "clearinghouse",
  "reconciliation",
]);
const eventFields = new Set(["name", "address", "logIndex", "args"]);
const reconciliationFields = new Set(["status", "missing"]);
const legFields = new Set([
  "batchId",
  "vault",
  "nonce",
  "sold",
  "matchedSell",
  "matchedBuy",
  "residualSell",
  "residualBuy",
  "explicitFeeQuote",
  "chargedCostQuote",
  "before0",
  "before1",
  "after0",
  "after1",
  "liquidity",
  "lower",
  "upper",
  "remainingBudgetQuote",
  "positionEpoch",
  "intentDigest",
  "flowSell",
  "flowBuy",
]);
function fieldsOnly(record: object, fields: Set<string>) {
  if (Object.keys(record).some((k) => !fields.has(k))) throw Error("unexpected-public-receipt-field");
}
function canonicalTransactions(b: IndexBlock, chainId: number) {
  const byHash = new Map<Hash, NormalizedReceipt>();
  for (const receipt of b.transactions) {
    if (
      receipt.schema !== "vennor.receipt.v1" || receipt.chainId !== String(chainId) ||
      receipt.blockNumber !== String(b.number) ||
      receipt.blockHash !== b.hash || !isHash(receipt.transactionHash) || !pos(receipt.transactionIndex)
    ) throw Error("invalid-index-receipt");
    fieldsOnly(receipt, receiptFields);
    fieldsOnly(receipt.reconciliation, reconciliationFields);
    for (const leg of receipt.legs) fieldsOnly(leg, legFields);
    const seen = new Map<number, Event>();
    for (const event of receipt.events) {
      fieldsOnly(event, eventFields);
      if (!pos(event.logIndex)) throw Error("invalid-log-index");
      const previous = seen.get(event.logIndex);
      if (previous && hashRecord(previous) !== hashRecord(event)) throw Error("conflicting-duplicate-log");
      seen.set(event.logIndex, event);
    }
    const events = [...seen.values()].sort((a, b) => a.logIndex - b.logIndex);
    const normalized = { ...receipt, events }, previous = byHash.get(receipt.transactionHash);
    if (previous && hashRecord(previous) !== hashRecord(normalized)) {
      throw Error("conflicting-duplicate-transaction");
    }
    byHash.set(receipt.transactionHash, normalized);
  }
  const rows = [...byHash.values()].sort((a, b) => a.transactionIndex - b.transactionIndex);
  let previousTx = -1, previousLog = -1;
  for (const r of rows) {
    if (r.transactionIndex <= previousTx) throw Error("conflicting-transaction-index");
    previousTx = r.transactionIndex;
    for (const event of r.events) {
      if (event.logIndex <= previousLog) throw Error("inconsistent-block-log-order");
      previousLog = event.logIndex;
    }
  }
  return rows;
}
export class ReceiptIndex {
  readonly #db: Database;
  readonly #scope: IndexScope;
  constructor(filename: string, scope: IndexScope) {
    if (
      !filename || !pos(scope.chainId) || !scope.chainId || !pos(scope.confirmations) ||
      !scope.confirmations ||
      !isHash(scope.deploymentHash) ||
      (scope.clearinghouse !== undefined && !isAddress(scope.clearinghouse)) ||
      (scope.buildId !== undefined && !isHash(scope.buildId)) ||
      (scope.sourceRevision !== undefined &&
        (typeof scope.sourceRevision !== "string" || !scope.sourceRevision.length))
    ) throw Error("invalid-index-scope");
    height(scope.startBlock);
    this.#scope = { ...scope };
    this.#db = new Database(filename, { strict: true });
    try {
      this.#db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS receipt_index_scope(id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS index_blocks(height INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS index_transactions(tx TEXT PRIMARY KEY,height INTEGER NOT NULL REFERENCES index_blocks(height) ON DELETE CASCADE,
        txi INTEGER NOT NULL,body TEXT NOT NULL,kind TEXT NOT NULL, UNIQUE(height,txi));
      CREATE TABLE IF NOT EXISTS index_events(tx TEXT NOT NULL REFERENCES index_transactions(tx) ON DELETE CASCADE,logi INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tx,logi));
      CREATE TABLE IF NOT EXISTS index_requests(vault TEXT NOT NULL,nonce TEXT NOT NULL,tx TEXT NOT NULL REFERENCES index_transactions(tx) ON DELETE CASCADE,
        digest TEXT,status TEXT NOT NULL,PRIMARY KEY(vault,nonce,tx));
      CREATE TABLE IF NOT EXISTS index_vaults(vault TEXT NOT NULL,tx TEXT NOT NULL REFERENCES index_transactions(tx) ON DELETE CASCADE,PRIMARY KEY(vault,tx));
      CREATE INDEX IF NOT EXISTS index_requests_tx ON index_requests(tx);
      CREATE INDEX IF NOT EXISTS index_vaults_tx ON index_vaults(tx);`);
      const key = hashRecord({ version: 2, ...scope, startBlock: String(scope.startBlock) });
      this.#db.transaction(() => {
        this.#db.query("INSERT OR IGNORE INTO receipt_index_scope(id,config) VALUES(1,?)").run(key);
        if (
          this.#db.query<{ config: string }, []>("SELECT config FROM receipt_index_scope WHERE id=1").get()
            ?.config !== key
        ) {
          throw Error("index-scope-changed");
        }
      }).immediate();
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }
  close() {
    this.#db.close();
  }
  #tip() {
    return this.#db.query<Tip, []>("SELECT height,hash FROM index_blocks ORDER BY height DESC LIMIT 1").get();
  }
  #hash(n: number) {
    return this.#db.query<{ hash: Hash }, [number]>("SELECT hash FROM index_blocks WHERE height=?").get(n)
      ?.hash;
  }
  cursor() {
    // One SQLite snapshot keeps the trailing log/transaction aligned with its block across concurrent syncs.
    const tip = this.#db.query<Tip & { txi: number | null; logi: number | null }, []>(`WITH tip AS (
      SELECT height,hash FROM index_blocks ORDER BY height DESC LIMIT 1)
      SELECT tip.height,tip.hash,t.txi,(SELECT MAX(logi) FROM index_events WHERE tx=t.tx) AS logi
      FROM tip LEFT JOIN index_transactions t USING(height) ORDER BY t.txi DESC LIMIT 1`).get();
    return tip
      ? {
        chainId: String(this.#scope.chainId),
        blockNumber: String(tip.height),
        blockHash: tip.hash,
        transactionIndex: tip.txi,
        logIndex: tip.logi,
      }
      : null;
  }
  #store(b: IndexBlock) {
    const n = height(b.number);
    this.#db.query("INSERT INTO index_blocks(height,hash) VALUES(?,?)").run(n, b.hash);
    // A nonce keeps its first terminal row. A flow adds rows instead: its open, then its settlement or close, so
    // a reorg of the end's block alone leaves the open as the nonce's latest row.
    const latest = this.#db.query<{ digest: Hash | null; status: RequestStatus }, [string, string]>(
      `SELECT r.digest,r.status FROM index_requests r JOIN index_transactions t USING(tx)
       WHERE r.vault=? AND r.nonce=? ORDER BY t.height DESC,t.txi DESC LIMIT 1`,
    );
    const openFlows = this.#db.query<{ nonce: string }, [string, string]>(
      "SELECT nonce FROM index_requests WHERE vault=? AND lower(digest)=? AND status='flow-open'",
    );
    const insert = this.#db.query("INSERT INTO index_requests(vault,nonce,tx,digest,status) VALUES(?,?,?,?,?)");
    const putRequest = {
      run(vault: string, nonce: string, tx: string, digest: Hash | null, status: RequestStatus) {
        if (!latest.get(vault, nonce)) insert.run(vault, nonce, tx, digest, status);
      },
    };
    const flowEnd = (vault: string, nonce: string, flowId: string) => {
      const prior = latest.get(vault, nonce);
      if (prior?.status !== "flow-open") return false;
      if (prior.digest?.toLowerCase() !== flowId.toLowerCase()) throw Error("flow-digest-mismatch");
      return true;
    };
    for (const receipt of canonicalTransactions(b, this.#scope.chainId)) {
      if (
        (this.#scope.clearinghouse &&
          receipt.clearinghouse.toLowerCase() !== this.#scope.clearinghouse.toLowerCase()) ||
        (this.#scope.buildId && receipt.buildId.toLowerCase() !== this.#scope.buildId.toLowerCase()) ||
        (this.#scope.sourceRevision && receipt.sourceRevision !== this.#scope.sourceRevision)
      ) throw Error("receipt-deployment-mismatch");
      const tx = receipt.transactionHash.toLowerCase();
      this.#db.query("INSERT INTO index_transactions(tx,height,txi,body,kind) VALUES(?,?,?,?,?)")
        .run(tx, n, receipt.transactionIndex, JSON.stringify(receipt), receipt.kind);
      for (const event of receipt.events) {
        this.#db.query("INSERT INTO index_events(tx,logi,body) VALUES(?,?,?)").run(
          tx,
          event.logIndex,
          JSON.stringify(event),
        );
      }
      for (const v of new Set(receipt.vaults.map((v) => v.toLowerCase()))) {
        if (!isAddress(v)) throw Error("invalid-index-vault");
        this.#db.query("INSERT INTO index_vaults(vault,tx) VALUES(?,?)").run(v, tx);
      }
      if (receipt.kind === "single" || receipt.kind === "paired") {
        for (const l of receipt.legs) {
          if (
            !isAddress(l.vault) || !isUint(l.nonce) || (l.intentDigest !== null && !isHash(l.intentDigest))
          ) throw Error("invalid-index-leg");
          const v = l.vault.toLowerCase();
          if (l.flowSell !== undefined) {
            // A resume closes the vault's flow in the same transaction; the FlowClosed id binds it to the open.
            const ends = receipt.events.filter((e) => e.name === "FlowClosed" && e.address.toLowerCase() === v);
            const flowId = ends[0]?.args.flowId;
            if (ends.length !== 1 || typeof flowId !== "string" || !isHash(flowId)) throw Error("invalid-index-flow");
            if (flowEnd(v, l.nonce, flowId)) {
              insert.run(v, l.nonce, tx, l.intentDigest, "settled");
              continue;
            }
          }
          putRequest.run(v, l.nonce, tx, l.intentDigest, "settled");
        }
      } else if (receipt.kind === "flow-open") {
        for (const e of receipt.events) {
          if (e.name !== "FlowOpened" || e.address.toLowerCase() !== receipt.clearinghouse.toLowerCase()) continue;
          const { vault, nonce, flowId } = e.args;
          if (!isAddress(vault) || !isUint(nonce) || typeof flowId !== "string" || !isHash(flowId)) {
            throw Error("invalid-index-flow");
          }
          putRequest.run(vault.toLowerCase(), nonce, tx, flowId, "flow-open");
        }
      } else if (receipt.kind !== "fragment" && receipt.kind !== "reverted") {
        // closeFlow, or an exit that sweeps the flow first.
        for (const e of receipt.events) {
          if (e.name !== "FlowClosed") continue;
          const flowId = e.args.flowId, v = e.address.toLowerCase();
          if (typeof flowId !== "string" || !isHash(flowId)) throw Error("invalid-index-flow");
          for (const { nonce } of openFlows.all(v, flowId.toLowerCase())) {
            if (flowEnd(v, nonce, flowId)) insert.run(v, nonce, tx, flowId, "closed");
          }
        }
      }
      if (receipt.kind !== "fragment" && receipt.kind !== "reverted") {
        for (const e of receipt.events) {
          if (e.name !== "NonceCancelled") continue;
          const { vault, nonce } = e.args;
          if (!isAddress(vault) || !isUint(nonce)) throw Error("invalid-index-cancellation");
          // cancelNonce can be called again after a fill or an earlier cancellation.
          putRequest.run(vault.toLowerCase(), nonce, tx, null, "cancelled");
        }
      }
    }
  }
  /** One SQL commit replaces an orphaned suffix and advances its event/transaction cursor together.
   * Bounded batches allow an interrupted backfill to resume without holding a write lock during RPC. */
  async sync(source: IndexSource) {
    const start = height(this.#scope.startBlock), target = height(await source.head());
    if (target < start) throw Error("head-precedes-deployment");
    const header = async (n: number) => {
      const h = await source.header(BigInt(n));
      checkHeader(h, n);
      return h;
    };
    const anchor = await header(start);
    if (anchor.hash !== this.#scope.deploymentHash) throw Error("deployment-anchor-reorg");
    let expected = this.#tip();
    let common = start - 1;
    if (expected) {
      const top = Math.min(target, expected.height);
      if ((await header(top)).hash === this.#hash(top)) common = top;
      else {
        // Canonical chains share a prefix. Binary search avoids fetching the entire orphaned suffix.
        let low = start, high = top - 1;
        while (low <= high) {
          const mid = low + Math.floor((high - low) / 2);
          if ((await header(mid)).hash === this.#hash(mid)) {
            common = mid;
            low = mid + 1;
          } else high = mid - 1;
        }
        if (common < start) throw Error("deployment-anchor-reorg");
      }
    }
    while (common < target || (expected && expected.height > target)) {
      const batch: IndexBlock[] = [];
      let parent = common < start ? anchor.parentHash : this.#hash(common);
      for (let n = common + 1; n <= Math.min(common + 64, target); n++) {
        const h = await header(n);
        if (h.parentHash !== parent || (n === start && h.hash !== anchor.hash)) {
          throw Error("chain-changed-during-sync");
        }
        const b = await source.block(h);
        checkHeader(b, n);
        if (b.hash !== h.hash || b.parentHash !== h.parentHash) throw Error("block-changed-during-sync");
        batch.push(b);
        parent = b.hash;
      }
      const end = common + batch.length;
      if ((await header(end)).hash !== parent) throw Error("chain-changed-during-sync");
      this.#db.transaction(() => {
        const live = this.#tip();
        if (live?.hash !== expected?.hash || live?.height !== expected?.height) {
          throw Error("index-writer-advanced");
        }
        this.#db.query("DELETE FROM index_blocks WHERE height>?").run(common);
        for (const b of batch) this.#store(b);
      }).immediate();
      common = end;
      expected = { height: end, hash: parent! };
    }
    return this.cursor();
  }
  #confirmation(n: number, tip: number) {
    const confirmations = tip - n + 1;
    return {
      confirmations,
      confirmationStatus: confirmations >= this.#scope.confirmations
        ? "confirmed" as const
        : "unconfirmed" as const,
    };
  }
  receipts(p: IndexPage = {}) {
    return this.#db.query<{ body: string; height: number; tip: number }, [number, number]>(
      `SELECT body,height,(SELECT MAX(height) FROM index_blocks) AS tip
    FROM index_transactions ORDER BY height DESC,txi DESC LIMIT ? OFFSET ?`,
    ).all(...page(p))
      .map((r) => ({ ...JSON.parse(r.body) as NormalizedReceipt, ...this.#confirmation(r.height, r.tip) }));
  }
  receipt(tx: Hash) {
    const row = this.#db.query<{ body: string; height: number; tip: number }, [string]>(
      `SELECT body,height,(SELECT MAX(height) FROM index_blocks) AS tip FROM index_transactions WHERE tx=?`,
    ).get(tx.toLowerCase());
    return row
      ? { ...JSON.parse(row.body) as NormalizedReceipt, ...this.#confirmation(row.height, row.tip) }
      : null;
  }
  #identity(row: Row & { tip: number }) {
    return {
      chainId: String(this.#scope.chainId),
      blockNumber: String(row.height),
      blockHash: row.hash,
      transactionHash: row.tx,
      transactionIndex: row.txi,
      ...this.#confirmation(row.height, row.tip),
    };
  }
  events(p: IndexPage = {}) {
    return this.#db.query<Row & { body: string; tip: number }, [number, number]>(
      `SELECT e.body,t.height,b.hash,t.tx,t.txi,(SELECT MAX(height) FROM index_blocks) AS tip
    FROM index_events e JOIN index_transactions t USING(tx) JOIN index_blocks b USING(height)
    ORDER BY t.height DESC,t.txi DESC,e.logi DESC LIMIT ? OFFSET ?`,
    ).all(...page(p)).map((r) => ({ ...JSON.parse(r.body) as Event, ...this.#identity(r) }));
  }
  #requestRows(vault: Address | null, nonce: string | null, p: IndexPage) {
    return this.#db.query<
      NonceRow & { tip: number },
      [string | null, string | null, string | null, number, number]
    >(`WITH latest AS (
      SELECT r.vault,r.nonce,r.digest,r.status,r.tx,t.height,t.txi,
      ROW_NUMBER() OVER(PARTITION BY r.vault,r.nonce ORDER BY t.height DESC,t.txi DESC) AS rank
      FROM index_requests r JOIN index_transactions t USING(tx))
    SELECT r.vault,r.nonce,r.digest,r.status,r.height,b.hash,r.tx,r.txi,(SELECT MAX(height) FROM index_blocks) AS tip
    FROM latest r JOIN index_blocks b USING(height)
    WHERE r.rank=1 AND (? IS NULL OR (r.vault=? AND r.nonce=?))
    ORDER BY r.height DESC,r.txi DESC,r.vault,r.nonce LIMIT ? OFFSET ?`).all(vault, vault, nonce, ...page(p))
      .map((r) => ({
        vault: r.vault,
        nonce: r.nonce,
        intentDigest: r.digest,
        status: r.status,
        ...this.#identity(r),
      }));
  }
  requests(p: IndexPage = {}) {
    return this.#requestRows(null, null, p);
  }
  request(vault: Address, nonce: string) {
    return this.#requestRows(vault.toLowerCase() as Address, nonce, { limit: 1 }).at(0) ?? null;
  }
  #vaultRows(vault: Address | null, p: IndexPage) {
    return this.#db.query<VaultRow & { tip: number }, [string | null, string | null, number, number]>(
      `WITH activity AS (
    SELECT v.vault,t.height,b.hash,t.tx,t.txi,t.kind,COUNT(*) OVER(PARTITION BY v.vault) AS observations,
    ROW_NUMBER() OVER(PARTITION BY v.vault ORDER BY t.height DESC,t.txi DESC) AS rank FROM index_vaults v
    JOIN index_transactions t USING(tx) JOIN index_blocks b USING(height) WHERE (? IS NULL OR v.vault=?))
    SELECT *, (SELECT MAX(height) FROM index_blocks) AS tip FROM activity WHERE rank=1 ORDER BY vault LIMIT ? OFFSET ?`,
    )
      .all(vault, vault, ...page(p)).map((r) => ({
        vault: r.vault,
        observedReceipts: r.observations,
        lastActivity: r.kind,
        ...this.#identity(r),
      }));
  }
  vaults(p: IndexPage = {}) {
    return this.#vaultRows(null, p);
  }
  vault(vault: Address) {
    return this.#vaultRows(vault.toLowerCase() as Address, { limit: 1 }).at(0) ?? null;
  }
}
