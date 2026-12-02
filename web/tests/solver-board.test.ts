import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalQuote, ExternalRfq } from "@vennor/sdk";
import { BoardError, openSolverBoard, roomExpiry, SolverBoard, solverStoreConfigured } from "../lib/solver-board-store";
import { boardOriginAllowed, readBoardDocument, solverBoardRequest } from "../lib/solver-board-http";

// The storage layer receives already-verified documents. Wallet signatures are exercised by SDK tests.
const hash = (value: number) => ("0x" + value.toString(16).padStart(64, "0")) as `0x${string}`;
const address = "0x00000000000000000000000000000000000000aa";
const request: ExternalRfq = {
  schema: "vennor-rfq/1", chainId: 1301, clearinghouse: address, deploymentBlockHash: hash(8),
  intentDigest: hash(1), signature: "0xaabb",
  intent: { vault: address, poolId: hash(10), policyHash: hash(11), positionEpoch: "1", nonce: "2",
    validAfter: "3", deadline: "100", lower: -30, upper: 30, sellToken0: true, sellAmount: "3", minBuyAmount: "3",
    minLiquidity: "1", minPriceWad: "1", maxPriceWad: "1", maxActionCostQuote: "0", maxExplicitFeeQuote: "0" },
};
const bid: ExternalQuote = { schema: "vennor-quote/1", intentDigest: hash(1), deploymentBlockHash: hash(8),
  remainingSell: "3", offeredBuy: "3", expiresAt: "80", signature: "0x1122", solver: address };
const owner = "a".repeat(64);
const sec = Math.floor(Date.now()/1000);
const now = sec + 2;
const signed = (data: unknown) => new Request("https://vennor.example/api/solver-rfqs", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});

test("private invites persist between independent solver clients and cannot be recovered by RFQ replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vennor-solver-board-"));
  const env = { VENNOR_SOLVER_DB: join(dir, "inbox.db") };
  const a = openSolverBoard("A", env), b = openSolverBoard("A", env), other = openSolverBoard("B", env);
  try {
    const id = await a.create(request, now + 600, now, owner);
    expect(id).toMatch(/^[a-f0-9]{48}$/);
    expect(await b.create(request, now + 600, now, owner)).toBe(id);
    expect(await a.create(request, now + 600, now, "b".repeat(64)).catch(e => e.status)).toBe(409);
    expect(await other.read(id, now).catch(e => e.status)).toBe(404);
    const random = (id[0] === "f" ? "0" : "f") + id.slice(1);
    expect(await a.read(random, now).catch(e => e.status)).toBe(404);
    await Promise.all([
      a.addQuote(id, bid, hash(10), now + 5, now),
      b.addQuote(id, { ...bid, offeredBuy: "7" }, hash(11), now + 30, now)
    ]);
    await b.addQuote(id, bid, hash(10), now + 6, now);
    expect((await a.read(id, now)).quotes).toHaveLength(2);
    expect((await b.read(id, now + 5)).quotes).toHaveLength(1);
    expect(await a.read(id, now + 601).catch(e => e.status)).toBe(410);
    expect(await b.addQuote(id, { ...bid, intentDigest: hash(2) }, hash(12), now+5, now).catch(e => e.status)).toBe(422);
    for (let i=2; i<8; i++) await b.addQuote(id, bid, hash(20 + i), now + 5, now);
    expect(await b.addQuote(id, bid, hash(70), now+6, now).catch(e => e.status)).toBe(429);
  } finally {
    a.close(); b.close(); other.close(); await rm(dir, { recursive: true });
  }
});

test("conditional-write retries retain other bids and bound concurrent updates on the shared store", async () => {
  type Cells = ConstructorParameters<typeof SolverBoard>[0];
  type State = Exclude<Awaited<ReturnType<Cells["read"]>>, null>;
  const cells = new Map<string,State>();
  let revision = 0, collisions = 0;
  const io: Cells = {
    async read(key) { return structuredClone(cells.get(key) ?? null); },
    async replace(key, rooms, expected) {
      if (cells.get(key)?.revision !== expected) { collisions++; return false; }
      cells.set(key, structuredClone({ rooms, revision: String(++revision) }));
      return true;
    },
    close() {},
  };
  const board = new SolverBoard(io, "fork", "test-only");
  const id = await board.create(request, now + 60, now, owner);
  await Promise.all([1,2,3].map(n => board.addQuote(id, { ...bid, offeredBuy: String(n) }, hash(n), now + 30, now)));
  expect(collisions).toBeGreaterThan(0);
  expect((await board.read(id, now)).quotes.map(q => q.offeredBuy).sort()).toEqual(["1","2","3"]);
});

test("a relay accepts a bounded non-executable envelope, expires against chain time, and only uses durable storage", async () => {
  expect(roomExpiry("140", "100", sec)).toBe(sec + 40);
  expect(roomExpiry("90000", "100", sec)).toBe(sec + 86_400);
  expect(() => roomExpiry("100", "100", sec)).toThrow(BoardError);
  expect(solverStoreConfigured({ VERCEL: "1", VENNOR_SOLVER_DB: "/tmp/test.sqlite" })).toBe(false);
  expect(solverStoreConfigured({ VERCEL: "1", BLOB_READ_WRITE_TOKEN: "configured" })).toBe(true);
  expect(await readBoardDocument(signed({ schema: "vennor-award/1" }), "vennor-rfq/1").catch(e => e.status)).toBe(400);
  expect(await readBoardDocument(signed({ schema: "vennor-quote/1", signature: "a".repeat(13_000) }), "vennor-quote/1").catch(e => e.status)).toBe(413);
  const result = await solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs"));
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(Object.keys(await result.json())).toEqual(["available"]);
});


test("browser Origin follows the addressed HTTP authority even when Next normalizes the internal URL", () => {
  const post = (origin: string, site?: string) => new Request("http://localhost:49176/api/solver-rfqs", {
    headers: { host: "127.0.0.1:49176", origin, ...(site ? { "sec-fetch-site": site } : {}) },
  });
  expect(boardOriginAllowed(post("http://127.0.0.1:49176", "same-origin"))).toBe(true);
  expect(boardOriginAllowed(post("http://127.0.0.1:49176"))).toBe(true);
  expect(boardOriginAllowed(post("https://other.example", "cross-site"))).toBe(false);
  expect(boardOriginAllowed(post("http://localhost:49176"))).toBe(false);
  expect(boardOriginAllowed(post("null"))).toBe(false);
});

test("malformed documents are rejected against the deployment before a read RPC is needed", async () => {
  const keys = ["BLOB_READ_WRITE_TOKEN", "VERCEL", "VENNOR_SOLVER_DB", "VENNOR_READ_RPC_URL", "VENNOR_WEB_DEPLOYMENT"];
  const before = new Map(keys.map(key => [key, process.env[key]]));
  const dir = await mkdtemp(join(tmpdir(), "vennor-solver-http-"));
  try {
    for (const key of keys) delete process.env[key];
    process.env.VENNOR_SOLVER_DB = join(dir, "qa.sqlite");
    process.env.VENNOR_READ_RPC_URL = "http://127.0.0.1:0";
    const res = await solverBoardRequest(signed({ schema: "vennor-rfq/1" }));
    expect(res.status).toBe(422);
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true });
  }
});
