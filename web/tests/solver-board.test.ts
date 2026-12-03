import { expect, setSystemTime, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { externalQuoteDigest, hashFlowIntent, hashIntent, type ExternalAward, type ExternalQuote, type ExternalRfq } from "@vennor/sdk";
import { BoardError, openSolverBoard, roomExpiry, SolverBoard, solverStoreConfigured } from "../lib/solver-board-store";
import { awardClaimMessage, boardOriginAllowed, readBoardDocument, solverBoardRequest } from "../lib/solver-board-http";
import { workspaceDeployment } from "../lib/deployment";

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
  const keys = ["BLOB_READ_WRITE_TOKEN", "VERCEL", "VENNOR_SOLVER_DB", "VENNOR_READ_RPC_URL", "VENNOR_WEB_DEPLOYMENT", "VENNOR_TRUSTED_PROXY"];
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

type Cells = ConstructorParameters<typeof SolverBoard>[0];
function memoryBoard() {
  const cells = new Map<string, Exclude<Awaited<ReturnType<Cells["read"]>>, null>>();
  let revision = 0;
  return new SolverBoard({
    async read(key) { return structuredClone(cells.get(key) ?? null); },
    async replace(key, rooms, expected) {
      if (cells.get(key)?.revision !== expected) return false;
      cells.set(key, structuredClone({ rooms, revision: String(++revision) }));
      return true;
    },
    close() {},
  }, "memory", "test-only");
}
const solverN = (n: number) => ("0x" + n.toString(16).padStart(40, "0")) as `0x${string}`;

test("a full room evicts its lowest offer per unit of sale only for a better offer", async () => {
  const board = memoryBoard();
  const id = await board.create(request, now + 60, now, owner);
  for (let i = 0; i < 64; i++) {
    await board.addQuote(id, { ...bid, solver: solverN(i + 1), offeredBuy: String(100 + i) }, hash(100 + i), now + 30, now);
  }
  const tie = { ...bid, solver: solverN(99), offeredBuy: "100" };
  const refused = await board.addQuote(id, tie, hash(400), now + 30, now).catch(e => e);
  expect([refused.status, refused.message]).toEqual([409, "Room full; your offer is below the current lowest."]);
  // 203 for 6 left beats 101 for 3 left (33.8 against 33.7 per unit), so the 101 bid goes next.
  await board.addQuote(id, { ...bid, solver: solverN(99), offeredBuy: "1000" }, hash(401), now + 30, now);
  await board.addQuote(id, { ...bid, solver: solverN(98), remainingSell: "6", offeredBuy: "203" }, hash(402), now + 30, now);
  const offers = (await board.read(id, now)).quotes.map(q => q.offeredBuy);
  expect(offers).toHaveLength(64);
  expect(offers).not.toContain("100");
  expect(offers).not.toContain("101");
  expect(offers).toContain("102");
  expect(offers).toContain("1000");
  expect(offers).toContain("203");
});

test("only public rooms are listed, with live bid counts and the awarded solver; a second award is refused", async () => {
  const board = memoryBoard();
  const secret = await board.create(request, now + 60, now, owner);
  const listed = { ...request, intentDigest: hash(2) };
  const open = await board.create(listed, now + 60, now, owner, true);
  await board.addQuote(secret, bid, hash(10), now + 30, now);
  await board.addQuote(open, { ...bid, intentDigest: hash(2) }, hash(11), now + 30, now);
  await board.addQuote(open, { ...bid, intentDigest: hash(2), offeredBuy: "4" }, hash(12), now + 5, now);
  expect(await board.listOpen(now)).toEqual([{
    id: open, vault: address, sellToken0: true, sellAmount: "3", expires: now + 60, bids: 2, intent: listed.intent,
  }]);
  expect((await board.listOpen(now + 5))[0]!.bids).toBe(1);
  expect(await board.listOpen(now + 60)).toEqual([]);
  // Re-creating a private request as public lists it under the same id.
  expect(await board.create(request, now + 60, now, owner, true)).toBe(secret);
  expect((await board.listOpen(now)).map(r => r.id).sort()).toEqual([secret, open].sort());

  const award = { schema: "vennor-award/1", intentDigest: hash(2), quoteDigest: hash(11), signature: "0x01", awardSignature: "0x02" } as ExternalAward;
  expect(await board.award(open, award, address, now)).toBe(address);
  expect(await board.award(open, award, address, now).catch(e => e.status)).toBe(409);
  expect(await board.addQuote(open, { ...bid, intentDigest: hash(2), offeredBuy: "9" }, hash(13), now + 30, now).catch(e => e.status)).toBe(409);
  expect((await board.listOpen(now)).find(r => r.id === open)?.awardedTo).toBe(address);
  expect((await board.read(open, now)).award).toEqual(award);
});

test("an awarded room and its awarded quote stay readable for a short grace after expiry", async () => {
  const board = memoryBoard();
  const plain = await board.create(request, now + 60, now, owner);
  const awarded = await board.create({ ...request, intentDigest: hash(2) }, now + 60, now, owner);
  await board.addQuote(awarded, { ...bid, intentDigest: hash(2) }, hash(11), now + 30, now);
  await board.addQuote(awarded, { ...bid, intentDigest: hash(2), offeredBuy: "4" }, hash(12), now + 30, now);
  await board.award(awarded, { schema: "vennor-award/1", intentDigest: hash(2), quoteDigest: hash(11), signature: "0x01", awardSignature: "0x02" }, address, now);
  expect(await board.read(plain, now + 61).catch(e => e.status)).toBe(410);
  const late = await board.read(awarded, now + 61);
  expect(late.expired).toBe(true);
  expect(late.quotes.map(q => q.offeredBuy)).toEqual(["3"]);
  expect((await board.read(awarded, now)).expired).toBe(false);
  expect(await board.read(awarded, now + 60 + 900).catch(e => e.status)).toBe(410);
  expect(await board.listOpen(now + 61)).toEqual([]);
});

async function withRelay(work: (env: Record<string, string>) => Promise<void>) {
  const keys = ["BLOB_READ_WRITE_TOKEN", "VERCEL", "VENNOR_SOLVER_DB", "VENNOR_READ_RPC_URL", "VENNOR_WEB_DEPLOYMENT"];
  const before = new Map(keys.map(key => [key, process.env[key]]));
  const dir = await mkdtemp(join(tmpdir(), "vennor-solver-relay-"));
  try {
    for (const key of keys) delete process.env[key];
    const env = { VENNOR_SOLVER_DB: join(dir, "relay.sqlite"), VENNOR_READ_RPC_URL: "http://127.0.0.1:0" };
    Object.assign(process.env, env);
    await work(env);
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true });
  }
}
const relayGet = (path: string, headers: Record<string, string> = {}) =>
  solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs" + path, { headers }), path.match(/^\/([0-9a-f]{48})/)?.[1]);

test("one client exhausting its read quota does not lock out another", async () => {
  await withRelay(async () => {
    process.env.VENNOR_TRUSTED_PROXY = "1";
    const id = "0".repeat(48);
    let status = 0, message = "";
    for (let i = 0; i < 300 && status !== 429; i++) {
      const res = await relayGet("/" + id, { "x-forwarded-for": "203.0.113.7, 10.0.0.1" });
      status = res.status;
      if (status === 429) message = (await res.json()).error;
      else expect(status).toBe(404);
    }
    expect(status).toBe(429);
    expect(message).toContain("your connection");
    expect((await relayGet("/" + id, { "x-forwarded-for": "198.51.100.4" })).status).toBe(404);
    process.env.VENNOR_TRUSTED_PROXY = "";
  });
});

test("the relay lists public rooms, keeps the award for its solver and rejects unverifiable or repeated awards", async () => {
  await withRelay(async env => {
    const { manifest: m } = await workspaceDeployment();
    const domain = { name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse } as const;
    const venue = { ...m, domain };
    const intent = { ...request.intent, vault: m.vaults[0].vault, poolId: m.poolId, policyHash: m.vaults[0].policyHash };
    const live: ExternalRfq = { ...request, chainId: m.chainId, clearinghouse: m.clearinghouse,
      deploymentBlockHash: m.blockHash, intent, intentDigest: hashIntent(intent, domain) };
    const solver = privateKeyToAccount(hash(0xbeef));
    const quote: ExternalQuote = { ...bid, solver: solver.address, intentDigest: live.intentDigest, deploymentBlockHash: m.blockHash };
    const digest = externalQuoteDigest(quote, venue);
    const board = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"), env);
    let id: string, hidden: string;
    try {
      hidden = await board.create(request, now + 600, now, owner);
      id = await board.create(live, now + 600, now, owner, true);
      await board.addQuote(id, quote, digest, now + 300, now);
    } finally { board.close(); }

    const listing = await (await relayGet("?open=1")).json();
    expect(listing).toEqual({ requests: [{ id, vault: intent.vault, sellToken0: true, sellAmount: "3", expires: now + 600, bids: 1,
      keeper: false, nonce: String(intent.nonce), positionEpoch: String(intent.positionEpoch), deadline: String(intent.deadline),
      flowId: hashFlowIntent(intent, domain) }] });
    expect(JSON.stringify(listing)).not.toContain(hidden);

    const post = (body: unknown) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + id, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.9" }, body: JSON.stringify(body),
    }), id);
    const award: ExternalAward = { schema: "vennor-award/1", intentDigest: live.intentDigest, quoteDigest: digest, signature: "0x01", awardSignature: "0x02" };
    // Signatures that cannot be parsed, or that select a quote this room never held, fail before any RPC call.
    expect((await post({ ...award, awardSignature: "0xzz" })).status).toBe(422);
    expect((await post({ ...award, quoteDigest: hash(77) })).status).toBe(422);

    const store = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"), env);
    try { await store.award(id, award, solver.address, now); } finally { store.close(); }
    expect((await post(award)).status).toBe(409);

    const plain = await (await relayGet("/" + id)).json();
    expect(plain.awardedTo).toBe(solver.address);
    expect(plain.award).toBeUndefined();
    const stranger = await privateKeyToAccount(hash(0xbad)).signMessage({ message: awardClaimMessage(id) });
    expect((await relayGet("/" + id, { "x-vennor-award-claim": stranger })).status).toBe(403);
    const claim = await solver.signMessage({ message: awardClaimMessage(id) });
    expect((await (await relayGet("/" + id, { "x-vennor-award-claim": claim })).json()).award).toEqual(award);
    // The 5 s listing cache still serves the earlier read; a later read shows the award.
    await Bun.sleep(5100);
    expect((await (await relayGet("?open=1")).json()).requests[0].awardedTo).toBe(solver.address);
  });
}, 15_000);

test("the per-client limit keys on the platform-set address before the client-supplied X-Forwarded-For", async () => {
  const { clientAddress, sharedClient } = await import("../lib/solver-board-http");
  const vercel = { VERCEL: "1" }, proxy = { VENNOR_TRUSTED_PROXY: "1" };
  expect(clientAddress(new Headers({ "x-forwarded-for": "1.1.1.1", "x-real-ip": "2.2.2.2" }), vercel)).toBe("2.2.2.2");
  expect(clientAddress(new Headers({ "x-forwarded-for": "1.1.1.1", "x-vercel-forwarded-for": "3.3.3.3" }), vercel)).toBe("3.3.3.3");
  // A trusted proxy appends the last hop; rotating the client-supplied first hop does not change the key.
  expect(clientAddress(new Headers({ "x-forwarded-for": "1.1.1.1, 10.0.0.1" }), proxy)).toBe("10.0.0.1");
  expect(clientAddress(new Headers({ "x-forwarded-for": "9.9.9.9, 10.0.0.1" }), proxy)).toBe("10.0.0.1");
  expect(clientAddress(new Headers({ "x-forwarded-for": "198.51.100.4" }), proxy)).toBe("198.51.100.4");
  // On Vercel the platform header always wins, and X-Forwarded-For alone is not trusted there either.
  expect(clientAddress(new Headers({ "x-forwarded-for": "198.51.100.4" }), vercel)).toBe(sharedClient);
  // With nothing in front of the app every header is client-written, so every caller shares one bucket.
  for (const headers of [{ "x-forwarded-for": "198.51.100.4" }, { "x-real-ip": "2.2.2.2" }, { "x-vercel-forwarded-for": "3.3.3.3" }, {}] as Record<string, string>[]) {
    expect(clientAddress(new Headers(headers), {})).toBe(sharedClient);
  }
});

test("without a trusted proxy a rotating X-Forwarded-For cannot escape the write limit, and each room has its own cap", async () => {
  await withRelay(async () => {
    // Bun keeps a deleted variable that an earlier test set, so clear it explicitly.
    process.env.VENNOR_TRUSTED_PROXY = "";
    const id = "1".repeat(48);
    const post = (headers: Record<string, string>) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + id, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}",
    }), id);
    const statuses: number[] = [];
    for (let i = 0; i < 16; i++) statuses.push((await post({ "x-forwarded-for": "203.0.113." + i })).status);
    // Earlier tests in this minute may already have used part of the shared bucket.
    const limited = statuses.indexOf(429);
    expect(limited).toBeGreaterThan(-1);
    expect(limited).toBeLessThanOrEqual(12);
    expect(statuses.slice(limited).every(s => s === 429)).toBe(true);

    process.env.VENNOR_TRUSTED_PROXY = "1";
    const room = "2".repeat(48);
    const roomPost = (i: number) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + room, {
      method: "POST", headers: { "content-type": "application/json", "x-real-ip": "198.51.100." + i }, body: "{}",
    }), room);
    const roomStatuses: number[] = [];
    for (let i = 0; i < 32; i++) roomStatuses.push((await roomPost(i)).status);
    expect(roomStatuses.slice(0, 30).every(s => s !== 429)).toBe(true);
    expect(roomStatuses.slice(30)).toEqual([429, 429]);

    // One address past its own cap stops at that cap and leaves the room open to everyone else.
    const busyRoom = "3".repeat(48);
    const busyPost = (ip: string) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + busyRoom, {
      method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: "{}",
    }), busyRoom);
    for (let i = 0; i < 40; i++) await busyPost("198.51.100.200");
    expect((await busyPost("198.51.100.201")).status).not.toBe(429);
    process.env.VENNOR_TRUSTED_PROXY = "";
  });
});

test("a shared-bucket flood gets a neutral message and cannot block the room creator's award", async () => {
  await withRelay(async env => {
    process.env.VENNOR_TRUSTED_PROXY = "";
    const { manifest: m } = await workspaceDeployment();
    const board = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"), env);
    let id: string;
    try { id = await board.create({ ...request, intentDigest: hash(3) }, now + 600, now, owner, true); } finally { board.close(); }
    const post = (body: unknown, headers: Record<string, string> = {}) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + id, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }), id);
    let flooded: Response | undefined;
    for (let i = 0; i < 20 && !flooded; i++) {
      const res = await post({ schema: "vennor-quote/1" });
      if (res.status === 429) flooded = res;
    }
    const message = (await flooded!.json()).error;
    expect(message).toBe("The relay is rate-limited right now. Wait a minute and retry.");
    expect(message).not.toContain("your connection");
    const award = { schema: "vennor-award/1", intentDigest: hash(3), quoteDigest: hash(77), signature: "0x01", awardSignature: "0x02" };
    // The creator's award passes the exhausted bucket and fails only on its (fake) signed terms.
    expect((await post(award, { "x-vennor-create-key": owner })).status).toBe(422);
    const stranger = await post(award, { "x-vennor-create-key": "b".repeat(64) });
    expect(stranger.status).toBe(429);
    expect((await stranger.json()).error).toBe(message);
    // The reserve carries only awards, even from the creator.
    expect((await post({ schema: "vennor-quote/1" }, { "x-vennor-create-key": owner })).status).toBe(429);
    const reads: number[] = [];
    for (let i = 0; i < 130; i++) reads.push((await relayGet("/" + id)).status);
    const limited = await relayGet("/" + id);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toBe(message);
  });
});

test("an over-cap caller rotating rooms with a wrong creation key gets a handful of store reads and never locks out the owner", async () => {
  await withRelay(async env => {
    process.env.VENNOR_TRUSTED_PROXY = "1";
    // A fresh minute, so the per-client and global buckets start empty.
    setSystemTime(new Date((Math.floor(sec/60) + 1) * 60_000 + 1000));
    const read = spyOn(SolverBoard.prototype, "read");
    try {
      const { manifest: m } = await workspaceDeployment();
      const board = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"), env);
      const ids: string[] = [];
      const digests = Array.from({ length: 20 }, (_, i) => ("0x" + (i % 16).toString(16) + hash(0x100 + i).slice(3)) as `0x${string}`);
      try {
        for (const intentDigest of digests) ids.push(await board.create({ ...request, intentDigest }, now + 600, now, owner, true));
      } finally { board.close(); }
      const post = (id: string, ip: string, body: unknown, key?: string) => solverBoardRequest(new Request("https://vennor.example/api/solver-rfqs/" + id, {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-real-ip": ip, ...(key && { "x-vennor-create-key": key }) },
      }), id);
      const award = { schema: "vennor-award/1", intentDigest: digests[0]!, quoteDigest: hash(77), signature: "0x01", awardSignature: "0x02" };

      // A quote flood from many addresses crowds the room; the creator's award still reaches verification.
      for (let i = 0; i < 30; i++) await post(ids[0]!, "198.51.100." + i, { schema: "vennor-quote/1" });
      expect((await post(ids[0]!, "198.51.100.30", { schema: "vennor-quote/1" })).status).toBe(429);
      expect((await post(ids[0]!, "198.51.100.31", award, owner)).status).toBe(422);

      const attacker = "203.0.113.66";
      for (let i = 0; i < 12; i++) await post(ids[1]!, attacker, { schema: "vennor-quote/1" });
      read.mockClear();
      const statuses = new Set<number>();
      for (let i = 0; i < 200; i++) {
        const id = i % 2 ? ids[i % ids.length]! : randomBytes(24).toString("hex");
        statuses.add((await post(id, attacker, award, "b".repeat(64))).status);
      }
      expect([...statuses]).toEqual([429]);
      // Only the client's few key checks read the store.
      expect(read.mock.calls.length).toBe(4);

      // Spreading over many addresses stops at the global ceiling.
      const ips = Array.from({ length: 20 }, (_, a) => "203.0.113." + (100 + a));
      for (const ip of ips) for (let i = 0; i < 12; i++) await post(ids[2]!, ip, { schema: "vennor-quote/1" });
      read.mockClear();
      for (const [a, ip] of ips.entries()) {
        for (let i = 0; i < 10; i++) expect((await post(ids[(a + i) % ids.length]!, ip, award, "b".repeat(64))).status).toBe(429);
      }
      // The global ceiling had already spent one check on the creator's award and four on the first attacker.
      expect(read.mock.calls.length).toBe(12 - 1 - 4);

      // Wrong keys cost the attackers, not the room: the owner's award on a hammered room still reaches verification.
      expect((await post(ids[3]!, "198.51.100.77", { ...award, intentDigest: digests[3]! }, owner)).status).toBe(422);
    } finally {
      read.mockRestore();
      setSystemTime();
      process.env.VENNOR_TRUSTED_PROXY = "";
    }
  });
});

test("the open list drops requests signed before the vault's position epoch moved on", async () => {
  const { epochCurrent } = await import("../lib/solver-board-http");
  const epochs = new Map([[address.toLowerCase(), 4n]]);
  expect(epochCurrent({ vault: address, positionEpoch: "3" }, epochs)).toBe(false);
  expect(epochCurrent({ vault: address, positionEpoch: "4" }, epochs)).toBe(true);
  // A request signed after a cached read is never dropped, nor is anything when the epoch read failed.
  expect(epochCurrent({ vault: address, positionEpoch: "5" }, epochs)).toBe(true);
  expect(epochCurrent({ vault: address, positionEpoch: "1" }, undefined)).toBe(true);
});

test("a room this relay issued that has since been cleared reads as expired, not unknown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vennor-solver-expired-"));
  const env = { VENNOR_SOLVER_DB: join(dir, "inbox.db") };
  const board = openSolverBoard("A", env);
  try {
    const id = await board.create(request, now + 5, now, owner);
    // Any later change to the same shard rewrites it without the expired room.
    const sibling = { ...request, intentDigest: request.intentDigest.slice(0, 3) + "e".repeat(63) } as ExternalRfq;
    await board.create(sibling, now + 600, now + 10, owner);
    const error = await board.read(id, now + 10).catch(e => e);
    expect(error.status).toBe(410);
    expect(error.message).toBe("This request has expired.");
  } finally {
    board.close();
    await rm(dir, { recursive: true });
  }
});

test("only rooms signed with the keeper recipe by the keeper curator are marked as keeper rooms", async () => {
  const { keeperRoom } = await import("../lib/solver-board-http");
  const keeper = "0x939B9B302E04Fc0774330e1704A782ACbE07c037";
  const { keeperCentre, keeperTerms } = await import("@vennor/sdk");
  const signed = (sellToken0: boolean, price: bigint) => ({
    nonce: "1000", validAfter: "1000", deadline: "4600", sellToken0, sellAmount: "2000000000000000000",
    ...Object.fromEntries(Object.entries(keeperTerms(keeperCentre(price), sellToken0, 2n * 10n ** 18n)).map(([k, v]) => [k, String(v)])),
  });
  const recipe = signed(true, 10n ** 18n);
  expect(keeperRoom(recipe as never, keeper.toLowerCase(), keeper)).toBe(true);
  // The keeper sells either side, around whatever the reference was.
  expect(keeperRoom(signed(false, 1_116_296_000_000_000_000n) as never, keeper, keeper)).toBe(true);
  expect(keeperRoom({ ...recipe, minPriceWad: "990000000000000000", maxPriceWad: "1010000000000000000" } as never, keeper, keeper)).toBe(false);
  expect(keeperRoom(recipe as never, "0x00000000000000000000000000000000000000a1", keeper)).toBe(false);
  expect(keeperRoom(recipe as never, keeper, undefined)).toBe(false);
  expect(keeperRoom({ ...recipe, minPriceWad: "1000000000000000000", maxPriceWad: "1000000000000000000" } as never, keeper, keeper)).toBe(false);
  expect(keeperRoom({ ...recipe, deadline: "1600" } as never, keeper, keeper)).toBe(false);
});
