import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DecisionRecord, hashFlowIntent, hashIntent } from "@vennor/sdk";
import { Database } from "bun:sqlite";
import { AgentStore } from "../src/store";
import { hashRecord } from "../src/hash";
import { decide } from "../src/manager";
import { managerFixture } from "./fixtures";

const locations: string[] = [];
afterEach(() => {
  for (const path of locations.splice(0)) rmSync(path, { recursive: true, force: true });
});
function filename() {
  const directory = mkdtempSync(join(tmpdir(), "vennor-store-"));
  locations.push(directory);
  return join(directory, "state.sqlite");
}
function fixture() {
  const { snapshot, config } = managerFixture("recenter");
  const decision = (nonce: string) => decide(snapshot, config, nonce);
  const scope = {
    chainId: snapshot.market.block.chainId,
    clearinghouse: snapshot.market.clearinghouse,
    vault: snapshot.vault,
  };
  const digest = (d: DecisionRecord) =>
    hashIntent(d.intent!, {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(scope.chainId),
      verifyingContract: scope.clearinghouse,
    });
  return { scope, configHash: config.configHash, decision, digest, signer: snapshot.curator };
}

test("allocation and recorded observations commit once; failures roll back the cursor", () => {
  const f = fixture(), db = new AgentStore(":memory:");
  try {
    const stable = hashRecord({ observation: "one" });
    const first = db.plan(f.scope, f.configHash, f.decision, stable);
    expect(first.intent?.nonce).toBe("0");
    expect(db.plan(f.scope, f.configHash, () => {
      throw Error("recomputed");
    }, stable)).toEqual(first);
    expect(db.getDecision(first.decisionId)?.decisionHash).toBe(hashRecord(first));
    expect(() => db.plan(f.scope, f.configHash, () => f.decision("9"))).toThrow(
      "decision-allocation-mismatch",
    );
    expect(() => db.reserveDecision({ ...first, decisionId: "duplicate-nonce" }, f.configHash)).toThrow(
      "nonce-already-reserved",
    );
    expect(() => db.reserveDecision({ ...first, reasons: ["changed"] }, f.configHash)).toThrow(
      "decision-id-conflict",
    );
    expect(() => db.reserveDecision(first, hashRecord("different-config"))).toThrow(
      "decision-config-mismatch",
    );
    expect(() => db.reserveDecision({ ...f.decision("1"), requestId: first.requestId }, f.configHash))
      .toThrow();
    expect(db.nextNonce(f.scope)).toBe("1");
    expect(db.nextNonce({ ...f.scope, chainId: "1" })).toBe("0");
    expect(db.nextNonce({ ...f.scope, vault: f.scope.clearinghouse })).toBe("0");
    const hold: DecisionRecord = {
      ...first,
      action: "hold",
      decisionId: "hold",
      intent: null,
      requestId: null,
      rootRequestId: null,
      supersedesRequestId: null,
      readyAt: null,
      maxMatchWaitMs: null,
    };
    db.plan(f.scope, f.configHash, () => hold);
    expect(db.getDecision("hold")?.status).toBe("observed");
    expect(db.nextNonce(f.scope)).toBe("1");
    db.reserveDecision(f.decision(((1n << 256n) - 1n).toString()), f.configHash);
    db.reserveDecision(f.decision("2"), f.configHash);
    expect(db.plan(f.scope, f.configHash, f.decision).intent?.nonce).toBe("1");
    expect(db.nextNonce(f.scope)).toBe("3");
  } finally {
    db.close();
  }
});

test("signing claims survive restart, returned signatures remain private, uncertain attempts cannot sign again", () => {
  const f = fixture(), path = filename(), proposed = f.decision("0"), digest = f.digest(proposed);
  let db = new AgentStore(path);
  try {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => db.beginAuthorization(proposed, f.configHash, hashRecord("wrong-digest"), f.signer)).toThrow(
      "digest-mismatch",
    );
    expect(db.getDecision(proposed.decisionId)).toBeNull();
    const first = db.beginAuthorization(proposed, f.configHash, digest, f.signer);
    expect(first.kind).toBe("sign");
    db.close();
    db = new AgentStore(path);
    expect(() => db.beginAuthorization(proposed, f.configHash, digest, f.signer)).toThrow(
      "in-flight-or-uncertain",
    );
    db.markUncertain(first.authorizationId);
    expect(db.getDecision(proposed.decisionId)?.status).toBe("uncertain");
    expect(() => db.beginAuthorization(proposed, f.configHash, digest, f.signer)).toThrow(
      "in-flight-or-uncertain",
    );
    expect(() =>
      db.beginAuthorization(proposed, f.configHash, digest, "0x1111111111111111111111111111111111111111")
    ).toThrow("authorization-conflict");
    db.completeAuthorization(first.authorizationId, "0xdeadbeef");
    db.completeAuthorization(first.authorizationId, "0xDEADBEEF");
    expect(() => db.completeAuthorization(first.authorizationId, "0xcafe")).toThrow("completion-conflict");
    expect(() => db.markUncertain(first.authorizationId)).toThrow("status-conflict");
    expect(db.beginAuthorization(proposed, f.configHash, digest, f.signer)).toEqual({
      kind: "signed",
      authorizationId: first.authorizationId,
      signature: "0xdeadbeef",
    });
    expect(JSON.stringify(db.getDecision(proposed.decisionId))).not.toContain("deadbeef");
  } finally {
    db.close();
  }
});
test("refuses an existing world-readable authorization database", () => {
  const path = filename();
  writeFileSync(path, "");
  chmodSync(path, 0o644);
  expect(() => new AgentStore(path)).toThrow("private-0600");
});

test("two independent processes reserve distinct scoped nonces under contention", async () => {
  const f = fixture(), path = filename(), base = f.decision("0");
  const code = `
    import {AgentStore} from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const [file, label, wire, encodedScope] = process.argv.slice(1);
    const decision=JSON.parse(wire),scope=JSON.parse(encodedScope),store=new AgentStore(file);
    try {
      const rows = [];
      for(let i=0;i<10;i++) {
        const record=store.plan(scope,decision.configHash,nonce=>({...decision,decisionId:label+"-"+i,
          requestId:label+"-"+i,intent:{...decision.intent,nonce}}));
        rows.push(record.intent.nonce);
      }
      console.log(JSON.stringify(rows));
    } finally {store.close();}
  `;
  const reserve = async (label: string) => {
    const child = Bun.spawn([
      process.execPath,
      "-e",
      code,
      path,
      label,
      JSON.stringify(base),
      JSON.stringify(f.scope),
    ], { stdout: "pipe", stderr: "pipe" });
    const [output, error, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (status !== 0) throw Error(error);
    return JSON.parse(output) as string[];
  };
  const rows = (await Promise.all([reserve("a"), reserve("b")])).flat();
  expect(new Set(rows)).toEqual(new Set(Array.from({ length: 20 }, (_, i) => String(i))));
});

test("public request directory scopes by deployment and omits signatures and private artifacts", async () => {
  const { RequestDirectory } = await import("../src/store");
  const f = fixture(), path = filename(), db = new AgentStore(path);
  const proposal = db.plan(f.scope, f.configHash, (nonce) => f.decision(nonce));
  const directory = new RequestDirectory(path, Number(f.scope.chainId), f.scope.clearinghouse, [
    f.scope.vault,
    f.scope.vault,
  ]);
  const foreign = new RequestDirectory(path, 1, f.scope.clearinghouse, [f.scope.vault, f.scope.vault]);
  try {
    const hold = {
      ...proposal,
      action: "hold" as const,
      decisionId: "held",
      requestId: null,
      rootRequestId: null,
      intent: null,
      readyAt: null,
      maxMatchWaitMs: null,
      reasons: ["cooldown"],
    };
    db.plan(f.scope, f.configHash, () => hold);
    expect(directory.decisions(5, 0)[0]).toMatchObject({
      action: "hold",
      reasons: ["cooldown"],
      authorizationStatus: "observed",
      vault: f.scope.vault,
    });
    expect(foreign.decisions(5, 0)).toEqual([]);
    const rows = directory.entries(5, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0].requestId).toBe(proposal.requestId);
    expect(rows[0].intentDigest).toBe(f.digest(proposal));
    expect(directory.entries(5, 0, "unknown")).toEqual([]);
    expect(foreign.entries(5, 0)).toEqual([]);
    expect(Object.keys(rows[0])).toEqual([
      "requestId",
      "rootRequestId",
      "revision",
      "readyAt",
      "decisionHash",
      "authorizationStatus",
      "vault",
      "nonce",
      "intentDigest",
    ]);
  } finally {
    foreign.close();
    directory.close();
    db.close();
  }
});

test("a FlowIntent authorization admits one resume Intent authorization, and only for its open flow", () => {
  const f = fixture(), db = new AgentStore(":memory:"), proposed = f.decision("0");
  const domain = {
    name: "VennorClearinghouse" as const,
    version: "1" as const,
    chainId: BigInt(f.scope.chainId),
    verifyingContract: f.scope.clearinghouse,
  };
  const flowDigest = (d: DecisionRecord) => hashFlowIntent(d.intent!, domain);
  const intentDigest = f.digest(proposed), flowId = flowDigest(proposed);
  try {
    expect(() => db.beginAuthorization(proposed, f.configHash, flowId, f.signer, "Intent")).toThrow(
      "authorization-digest-mismatch",
    );
    expect(() => db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "FlowIntent")).toThrow(
      "authorization-digest-mismatch",
    );
    const rest = db.beginAuthorization(proposed, f.configHash, flowId, f.signer, "FlowIntent");
    expect(rest.kind).toBe("sign");
    expect(db.getDecision(proposed.decisionId)?.primaryType).toBe("FlowIntent");
    expect(() => db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent", flowId)).toThrow(
      "flow-authorization-incomplete",
    );
    db.completeAuthorization(rest.authorizationId, "0xaa");
    expect(() => db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent")).toThrow(
      "flow-not-open-for-resume",
    );
    expect(() =>
      db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent", hashRecord("other flow"))
    ).toThrow("flow-not-open-for-resume");
    const resume = db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent", flowId);
    expect(resume.kind).toBe("sign");
    expect(resume.authorizationId).not.toBe(rest.authorizationId);
    expect(() => db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent", flowId)).toThrow(
      "in-flight-or-uncertain",
    );
    db.completeAuthorization(resume.authorizationId, "0xbb");
    expect(db.beginAuthorization(proposed, f.configHash, intentDigest, f.signer, "Intent", flowId)).toEqual({
      kind: "signed",
      authorizationId: resume.authorizationId,
      signature: "0xbb",
    });
    expect(db.beginAuthorization(proposed, f.configHash, flowId, f.signer, "FlowIntent")).toEqual({
      kind: "signed",
      authorizationId: rest.authorizationId,
      signature: "0xaa",
    });
    expect(db.getDecision(proposed.decisionId)?.status).toBe("signed");
    const plain = f.decision("1");
    expect(db.beginAuthorization(plain, f.configHash, f.digest(plain), f.signer).kind).toBe("sign");
    expect(db.getDecision(plain.decisionId)?.primaryType).toBe("Intent");
    expect(() => db.beginAuthorization(plain, f.configHash, flowDigest(plain), f.signer, "FlowIntent")).toThrow(
      "authorization-conflict",
    );
  } finally {
    db.close();
  }
});

test("a store written before primary types fails to open with a clear error", () => {
  const path = filename();
  writeFileSync(path, "", { mode: 0o600 });
  const old = new Database(path);
  old.exec(`CREATE TABLE decisions (
    decision_id TEXT PRIMARY KEY, body TEXT NOT NULL, decision_hash TEXT NOT NULL, config_hash TEXT NOT NULL,
    scope TEXT, nonce TEXT, status TEXT NOT NULL, authorization_id TEXT UNIQUE, digest TEXT, signer TEXT,
    signature TEXT, UNIQUE(scope,nonce))`);
  old.close();
  expect(() => new AgentStore(path)).toThrow("agent-store-schema-outdated");
});
