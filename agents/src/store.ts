import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { type Address, type Hash, type Hex, isAddress, isHex, zeroAddress } from "viem";
import { type DecisionRecord, hashFlowIntent, hashIntent, validateDecisionRecord } from "@vennor/sdk";
import { hashRecord } from "./hash";
import type { PrimaryType } from "./signer";

export type NonceScope = { chainId: string; clearinghouse: Address; vault: Address };
type Status = "observed" | "reserved" | "signing" | "uncertain" | "signed";
type Authorization = { kind: "sign"; authorizationId: string } | {
  kind: "signed";
  authorizationId: string;
  signature: Hex;
};
type StoredDecision = {
  decision_id: string;
  body: string;
  decision_hash: Hash;
  config_hash: Hash;
  status: Status;
};
type StoredAuthorization = {
  authorization_id: string | null;
  signer: Address | null;
  digest: Hash | null;
  signature: Hex | null;
  status: Status;
  primary_type: PrimaryType | null;
};
const maxUint = (1n << 256n) - 1n;

function scopeKey(scope: NonceScope) {
  if (
    typeof scope.chainId !== "string" || scope.chainId.length > 78 || !/^[1-9][0-9]*$/.test(scope.chainId) ||
    BigInt(scope.chainId) > maxUint || !isAddress(scope.clearinghouse, { strict: false }) ||
    !isAddress(scope.vault, { strict: false }) ||
    scope.clearinghouse.toLowerCase() === zeroAddress || scope.vault.toLowerCase() === zeroAddress
  ) throw Error("invalid-nonce-scope");
  return [scope.chainId, scope.clearinghouse.toLowerCase(), scope.vault.toLowerCase()].join("/");
}
function hash(value: unknown): Hash {
  if (typeof value !== "string" || !/^0x[\da-f]{64}$/i.test(value)) throw Error("invalid-hash");
  return value.toLowerCase() as Hash;
}

export class AgentStore {
  readonly #db: Database;

  constructor(filename: string) {
    if (!filename) throw Error("private-database-path-required");
    if (filename !== ":memory:") {
      filename = resolve(filename);
      // SQLite inherits permissions from its database when creating rollback journals.
      const fd = openSync(filename, constants.O_NOFOLLOW | constants.O_RDWR | constants.O_CREAT, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw Error("database-must-be-private-0600");
      } finally {
        closeSync(fd);
      }
    }
    this.#db = new Database(filename, { strict: true });
    try {
      this.#db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
      const columns = this.#db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('decisions')").all();
      if (columns.length && !columns.some((c) => c.name === "primary_type")) {
        throw Error("agent-store-schema-outdated: decisions has no primary_type column; start a new store");
      }
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS decisions (
          decision_id TEXT PRIMARY KEY, body TEXT NOT NULL, decision_hash TEXT NOT NULL, config_hash TEXT NOT NULL,
          scope TEXT, nonce TEXT, status TEXT NOT NULL CHECK(status IN ('observed','reserved','signing','uncertain','signed')),
          authorization_id TEXT UNIQUE, digest TEXT, signer TEXT, signature TEXT,
          primary_type TEXT CHECK(primary_type IN ('Intent','FlowIntent')),
          UNIQUE(scope,nonce)
        );
        CREATE TABLE IF NOT EXISTS resume_authorizations (
          decision_id TEXT PRIMARY KEY REFERENCES decisions(decision_id), authorization_id TEXT NOT NULL UNIQUE,
          digest TEXT NOT NULL, signer TEXT NOT NULL, signature TEXT,
          status TEXT NOT NULL CHECK(status IN ('signing','uncertain','signed'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS decision_request_ids ON decisions(json_extract(body,'$.requestId'));
        CREATE TABLE IF NOT EXISTS nonce_cursors (scope TEXT PRIMARY KEY,next_nonce TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS planning_keys (
          planning_key TEXT PRIMARY KEY, scope TEXT NOT NULL, config_hash TEXT NOT NULL,
          decision_id TEXT NOT NULL REFERENCES decisions(decision_id)
        );
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  nextNonce(scope: NonceScope): string {
    const next =
      this.#db.query<{ next_nonce: string }, [string]>("SELECT next_nonce FROM nonce_cursors WHERE scope=?")
        .get(scopeKey(scope))?.next_nonce ?? "0";
    if (BigInt(next) > maxUint) throw Error("nonce-space-exhausted");
    return next;
  }

  /** Synchronous decision construction keeps allocation, recording and optional observation deduplication atomic. */
  plan(
    scope: NonceScope,
    configHash: Hash,
    decide: (nonce: string) => DecisionRecord,
    planningKey?: Hash,
  ): DecisionRecord {
    const key = scopeKey(scope);
    const config = hash(configHash);
    const observation = planningKey === undefined ? undefined : hash(planningKey);
    return this.#db.transaction(() => {
      if (observation) {
        const previous = this.#db.query<{ scope: string; config_hash: Hash; decision_id: string }, [string]>(
          "SELECT scope,config_hash,decision_id FROM planning_keys WHERE planning_key=?",
        ).get(observation);
        if (previous) {
          if (previous.scope !== key || previous.config_hash !== config) throw Error("planning-key-conflict");
          return this.getDecision(previous.decision_id)!.decision;
        }
      }
      const nonce = this.nextNonce(scope);
      const decision = decide(nonce);
      if (
        decision.intent && (decision.intent.nonce !== nonce || !decision.market || scopeKey({
              chainId: decision.market.block.chainId,
              clearinghouse: decision.market.clearinghouse,
              vault: decision.intent.vault,
            }) !== key)
      ) {
        throw Error("decision-allocation-mismatch");
      }
      this.#reserve(decision, config);
      if (!decision.intent) {
        this.#db.query("UPDATE decisions SET scope=? WHERE decision_id=? AND scope IS NULL").run(
          key,
          decision.decisionId,
        );
      }
      if (observation) {
        this.#db.query("INSERT INTO planning_keys VALUES (?,?,?,?)").run(
          observation,
          key,
          config,
          decision.decisionId,
        );
      }
      return decision;
    }).immediate();
  }

  reserveDecision(decision: DecisionRecord, configHash: Hash): void {
    this.#db.transaction(() => this.#reserve(decision, hash(configHash))).immediate();
  }

  #reserve(decision: DecisionRecord, config: Hash): void {
    const decisionHash = hashRecord(decision);
    const verified = validateDecisionRecord(decision);
    if (!verified.ok) throw Error("invalid-decision: " + JSON.stringify(verified.errors));
    if (hash(decision.configHash) !== config) throw Error("decision-config-mismatch");
    const existing = this.#db.query<{ decision_hash: string; config_hash: string }, [string]>(
      "SELECT decision_hash,config_hash FROM decisions WHERE decision_id=?",
    ).get(decision.decisionId);
    if (existing) {
      if (existing.decision_hash !== decisionHash || existing.config_hash !== config) {
        throw Error("decision-id-conflict");
      }
      return;
    }
    const intent = decision.intent;
    const scope = intent && decision.market
      ? {
        chainId: decision.market.block.chainId,
        clearinghouse: decision.market.clearinghouse,
        vault: intent.vault,
      }
      : null;
    const key = scope && scopeKey(scope);
    if (key && this.#db.query("SELECT 1 FROM decisions WHERE scope=? AND nonce=?").get(key, intent!.nonce)) {
      throw Error("nonce-already-reserved");
    }
    this.#db.query(
      "INSERT INTO decisions(decision_id,body,decision_hash,config_hash,scope,nonce,status) VALUES (?,?,?,?,?,?,?)",
    )
      .run(
        decision.decisionId,
        JSON.stringify(decision),
        decisionHash,
        config,
        key,
        intent?.nonce ?? null,
        intent ? "reserved" : "observed",
      );
    if (scope && intent && intent.nonce === this.nextNonce(scope)) {
      let next = BigInt(intent.nonce) + 1n;
      const reserved = this.#db.query("SELECT 1 FROM decisions WHERE scope=? AND nonce=?");
      while (reserved.get(key, next.toString())) next++;
      this.#db.query(
        "INSERT INTO nonce_cursors VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET next_nonce=excluded.next_nonce",
      )
        .run(key, next.toString());
    }
  }

  /** Read decision evidence without exposing the separately restricted signer identity or signature. */
  getDecision(
    id: string,
  ): {
    decision: DecisionRecord;
    decisionHash: Hash;
    configHash: Hash;
    status: Status;
    primaryType: PrimaryType | null;
  } | null {
    const row = this.#db.query<StoredDecision & { primary_type: PrimaryType | null }, [string]>(
      "SELECT decision_id,body,decision_hash,config_hash,status,primary_type FROM decisions WHERE decision_id=?",
    ).get(id);
    if (!row) return null;
    const decision = JSON.parse(row.body) as DecisionRecord;
    if (hashRecord(decision) !== row.decision_hash) throw Error("stored-decision-hash-mismatch");
    return {
      decision,
      decisionHash: row.decision_hash,
      configHash: row.config_hash,
      status: row.status,
      primaryType: row.primary_type,
    };
  }

  /** Commit signing intent before invoking an external signer. A crash leaves the digest in flight.
   * A decision is signed once, as `Intent` or as `FlowIntent`. A `FlowIntent` decision may later get one
   * `Intent` authorization to resume its flow (spec 3.3); the caller passes the flow id it read open on chain. */
  beginAuthorization(
    decision: DecisionRecord,
    configHash: Hash,
    digest: Hash,
    signer: Address,
    primaryType: PrimaryType = "Intent",
    openFlowId?: Hash,
  ): Authorization {
    const config = hash(configHash);
    const message = hash(digest);
    if (!isAddress(signer, { strict: false }) || signer.toLowerCase() === zeroAddress) {
      throw Error("invalid-signer");
    }
    const identity = signer.toLowerCase() as Address;
    return this.#db.transaction((): Authorization => {
      if (!decision.intent || !decision.market || decision.action !== "propose-rebalance") {
        throw Error("decision-not-signable");
      }
      this.#reserve(decision, config);
      const market = decision.market;
      if (primaryType !== "Intent" && primaryType !== "FlowIntent") throw Error("invalid-primary-type");
      const hashFor = primaryType === "FlowIntent" ? hashFlowIntent : hashIntent;
      if (
        market.domainName !== "VennorClearinghouse" || market.domainVersion !== "1" ||
        hashFor(decision.intent, {
            name: market.domainName,
            version: market.domainVersion,
            chainId: BigInt(market.block.chainId),
            verifyingContract: market.clearinghouse,
          }) !== message
      ) throw Error("authorization-digest-mismatch");
      const row = this.#db.query<StoredAuthorization, [string]>(
        "SELECT authorization_id,signer,digest,signature,status,primary_type FROM decisions WHERE decision_id=?",
      ).get(decision.decisionId)!;
      if (row.authorization_id && row.primary_type === "FlowIntent" && primaryType === "Intent") {
        return this.#beginResume(decision, config, row, message, identity, openFlowId);
      }
      if (row.authorization_id) {
        if (row.digest !== message || row.signer !== identity || row.primary_type !== primaryType) {
          throw Error("authorization-conflict");
        }
        if (row.status === "signed" && row.signature !== null) {
          return { kind: "signed", authorizationId: row.authorization_id, signature: row.signature };
        }
        throw Error("authorization-in-flight-or-uncertain");
      }
      const authorizationId = hashRecord({
        decisionHash: hashRecord(decision),
        configHash: config,
        digest: message,
        signer: identity,
      });
      this.#db.query(
        "UPDATE decisions SET authorization_id=?,digest=?,signer=?,primary_type=?,status='signing' WHERE decision_id=?",
      )
        .run(authorizationId, message, identity, primaryType, decision.decisionId);
      return { kind: "sign", authorizationId };
    }).immediate();
  }

  #beginResume(
    decision: DecisionRecord,
    config: Hash,
    flow: StoredAuthorization,
    message: Hash,
    identity: Address,
    openFlowId: Hash | undefined,
  ): Authorization {
    if (flow.status !== "signed" || flow.signature === null) throw Error("flow-authorization-incomplete");
    if (openFlowId === undefined || hash(openFlowId) !== flow.digest) throw Error("flow-not-open-for-resume");
    if (flow.signer !== identity) throw Error("authorization-conflict");
    const row = this.#db.query<Omit<StoredAuthorization, "primary_type">, [string]>(
      "SELECT authorization_id,signer,digest,signature,status FROM resume_authorizations WHERE decision_id=?",
    ).get(decision.decisionId);
    if (row) {
      if (row.digest !== message || row.signer !== identity) throw Error("authorization-conflict");
      if (row.status === "signed" && row.signature !== null) {
        return { kind: "signed", authorizationId: row.authorization_id!, signature: row.signature };
      }
      throw Error("authorization-in-flight-or-uncertain");
    }
    const authorizationId = hashRecord({
      decisionHash: hashRecord(decision),
      configHash: config,
      digest: message,
      signer: identity,
      resumes: flow.digest,
    });
    this.#db.query(
      "INSERT INTO resume_authorizations(decision_id,authorization_id,digest,signer,status) VALUES (?,?,?,?,'signing')",
    ).run(decision.decisionId, authorizationId, message, identity);
    return { kind: "sign", authorizationId };
  }

  completeAuthorization(id: string, signature: Hex): void {
    if (!isHex(signature, { strict: true }) || signature.length % 2 !== 0) {
      throw Error("invalid-signature-bytes");
    }
    const bytes = signature.toLowerCase();
    const changes = ["decisions", "resume_authorizations"].reduce(
      (n, table) =>
        n + this.#db.query(`UPDATE ${table} SET status='signed',signature=? WHERE authorization_id=?
      AND (status IN ('signing','uncertain') OR (status='signed' AND signature=?))`).run(bytes, id, bytes).changes,
      0,
    );
    if (changes !== 1) throw Error("authorization-completion-conflict");
  }

  markUncertain(id: string): void {
    const changes = ["decisions", "resume_authorizations"].reduce(
      (n, table) =>
        n + this.#db.query(
          `UPDATE ${table} SET status='uncertain' WHERE authorization_id=? AND status IN ('signing','uncertain')`,
        ).run(id).changes,
      0,
    );
    if (changes !== 1) throw Error("authorization-status-conflict");
  }
}

/** Read-only view for the receipt service. Signing material and private artifact URIs stay in custody. */
export class RequestDirectory {
  readonly #db: Database;
  readonly #scopes: [string, string];

  constructor(filename: string, chainId: number, clearinghouse: Address, vaults: [Address, Address]) {
    this.#scopes = vaults.map((vault) => scopeKey({ chainId: String(chainId), clearinghouse, vault })) as [
      string,
      string,
    ];
    this.#db = new Database(filename, { readonly: true, strict: true });
  }

  entries(limit: number, offset: number, requestId: string | null = null) {
    const rows = this.#db.query<
      Pick<StoredDecision, "body" | "decision_hash" | "status">,
      [string, string, string | null, string | null, number, number]
    >(
      `SELECT body,decision_hash,status FROM decisions
       WHERE scope IN (?,?) AND nonce IS NOT NULL AND (? IS NULL OR json_extract(body,'$.requestId')=?)
       ORDER BY rowid DESC LIMIT ? OFFSET ?`,
    ).all(...this.#scopes, requestId, requestId, limit, offset);
    return rows.map((row) => {
      const d: DecisionRecord = JSON.parse(row.body);
      if (hashRecord(d) !== row.decision_hash || !d.intent || !d.market) {
        throw Error("stored-decision-hash-mismatch");
      }
      return {
        requestId: d.requestId,
        rootRequestId: d.rootRequestId,
        revision: d.revision,
        readyAt: d.readyAt,
        decisionHash: row.decision_hash,
        authorizationStatus: row.status,
        vault: d.intent.vault,
        nonce: d.intent.nonce,
        intentDigest: hashIntent(d.intent, {
          name: "VennorClearinghouse",
          version: "1",
          chainId: BigInt(d.market.block.chainId),
          verifyingContract: d.market.clearinghouse,
        }),
      };
    });
  }

  decisions(limit: number, offset: number) {
    const rows = this.#db.query<StoredDecision & { vault_scope: string }, [string, string, number, number]>(
      `SELECT d.body,d.decision_hash,d.status,COALESCE(d.scope,(SELECT k.scope FROM planning_keys k WHERE k.decision_id=d.decision_id LIMIT 1)) AS vault_scope
       FROM decisions d WHERE vault_scope IN (?,?) ORDER BY d.rowid DESC LIMIT ? OFFSET ?`,
    ).all(...this.#scopes, limit, offset);
    return rows.map((row) => {
      const d: DecisionRecord = JSON.parse(row.body);
      if (hashRecord(d) !== row.decision_hash) throw Error("stored-decision-hash-mismatch");
      return {
        decisionId: d.decisionId,
        strategyId: d.strategyId,
        action: d.action,
        reasons: d.reasons,
        recordedAt: d.recordedAt,
        vault: row.vault_scope.split("/")[2],
        authorizationStatus: row.status,
      };
    });
  }

  close() {
    this.#db.close();
  }
}
