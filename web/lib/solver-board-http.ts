import { createHash, randomBytes } from "node:crypto";
import { type Address, createPublicClient, http, isAddressEqual, recoverMessageAddress, type Hex } from "viem";
import {
  externalQuoteDigest, hashFlowIntent, type Intent, isKeeperRecipe, parseExternalAward, parseExternalQuote, parseExternalRfq, type ExternalSolverDomain,
  strategyVaultAbi, verifyDeployment, verifyExternalAward, verifyExternalQuote, verifyExternalRfq, type VerifiedDeployment,
} from "@vennor/sdk";
import { workspaceDeployment } from "./deployment";
import { readRpcUrl } from "./pair-observer";
import { BoardError, openSolverBoard, roomExpiry, solverStoreConfigured } from "./solver-board-store";

const payloadLimit = 12 * 1024;
let quota = { minute: 0, writes: 0, reads: 0, claims: 0 };
let verifying = 0;
// Per-client minute buckets, least recently used first. The global ceiling above still applies.
const clients = new Map<string, typeof quota>();
const clientLimit = { writes: 12, reads: 120, claims: 4, entries: 4096 };
// Per-room minute buckets: submissions to one request are capped whoever sends them, counted before any validation.
// Past the client or room cap, a post carrying the room's private creation key may still deliver the curator's award
// from a small reserve, so a quote flood cannot block it. Checking that key reads the store, so each check is charged
// to the sender's client bucket and to a global claims ceiling, never to the room: a wrong key cannot use up the owner's reserve.
const claimLimit = 12;
const rooms = new Map<string, { minute: number; writes: number; awards: number }>();
const roomLimit = { writes: 30, awards: 3, entries: 4096 };
let listing: { scope: string; at: number; requests: Awaited<ReturnType<ReturnType<typeof openSolverBoard>["listOpen"]>> } | undefined;

/** Every caller whose address no trusted proxy vouches for shares this one bucket. */
export const sharedClient = "shared";

/**
 * The caller's address, only where something in front of the app sets it. On Vercel the edge writes
 * x-vercel-forwarded-for and x-real-ip, so a client cannot rotate them. Behind another proxy, VENNOR_TRUSTED_PROXY
 * says it writes x-real-ip or appends the last X-Forwarded-For hop. With neither, every header is whatever the client
 * sent, so all callers share one bucket.
 */
export function clientAddress(headers: Headers, env: Record<string, string | undefined> = process.env) {
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim();
  const proxied = !!env.VENNOR_TRUSTED_PROXY;
  if (env.VERCEL || proxied) {
    const platform = first("x-vercel-forwarded-for") || first("x-real-ip");
    if (platform) return platform;
  }
  const last = proxied ? headers.get("x-forwarded-for")?.split(",").map((hop) => hop.trim()).filter(Boolean).at(-1) : undefined;
  return last || sharedClient;
}

/**
 * The current position epoch of each manifest vault, from the relay's read RPC. A request signed at an older epoch can
 * never be awarded or settled. Undefined when the read fails, so an RPC outage never empties the list.
 */
async function vaultEpochs(vaults: readonly Address[], chainId: number) {
  try {
    const client = createPublicClient({ cacheTime: 0, transport: http(readRpcUrl(chainId), { batch: true, timeout: 4000, retryCount: 1 }) });
    const epochs = await Promise.all(vaults.map(address => client.readContract({ address, abi: strategyVaultAbi, functionName: "positionEpoch" })));
    return new Map(vaults.map((v, i) => [v.toLowerCase(), epochs[i]!]));
  } catch { return undefined; }
}

/** False for a request signed before the vault's position last changed. */
export function epochCurrent(intent: { vault: unknown; positionEpoch: unknown }, epochs: Map<string, bigint> | undefined) {
  const now = epochs?.get(String(intent.vault).toLowerCase());
  try { return now === undefined || BigInt(String(intent.positionEpoch)) >= now; } catch { return false; }
}

/**
 * The keeper's recipe (isKeeperRecipe in sdk/src/keeper-recipe.ts): a one-hour flow inside a band centred on the
 * reference when it was signed, nonce equal to validAfter, signed by the vault curator the manifest names as keeper. Those rooms are awarded on the keeper's
 * 5-minute cadence; any other public room is awarded by its curator by hand.
 */
export function keeperRoom(intent: Intent, curator: string | undefined, keeper: string | undefined) {
  return !!keeper && !!curator && curator.toLowerCase() === keeper.toLowerCase() && isKeeperRecipe(intent);
}

function clientQuota(request: Request, minute: number) {
  const client = clientAddress(request.headers);
  const previous = clients.get(client);
  clients.delete(client);
  const bucket = previous?.minute === minute ? previous : { minute, writes: 0, reads: 0, claims: 0 };
  clients.set(client, bucket);
  if (clients.size > clientLimit.entries) clients.delete(clients.keys().next().value!);
  return bucket;
}

/** A caller behind no trusted proxy shares its bucket with everyone else, so the limit is not its own connection's. */
function limitMessage(request: Request) {
  return clientAddress(request.headers) === sharedClient
    ? "The relay is rate-limited right now. Wait a minute and retry."
    : "Too many relay requests from your connection. Wait a minute and retry.";
}

/** True when key is the private creation key the room was created with. */
async function createdBy(id: string, key: string) {
  const m = (await workspaceDeployment()).manifest;
  const board = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"));
  try {
    const { creator } = await board.read(id, Math.floor(Date.now()/1000));
    return creator === createHash("sha256").update(key).digest("hex");
  } catch { return false; } finally { board.close(); }
}

/** The message an awarded solver signs (EIP-191) and sends as x-vennor-award-claim to read its award. */
export function awardClaimMessage(id: string) {
  return `Vennor award claim\nRoom: ${id}`;
}

async function claimedBy(id: string, solver: string, signature: string) {
  try {
    return isAddressEqual(await recoverMessageAddress({ message: awardClaimMessage(id), signature: signature as Hex }), solver as Hex);
  } catch { return false; }
}

export async function readBoardDocument(request: Request, ...schemas: ("vennor-rfq/1" | "vennor-quote/1" | "vennor-award/1")[]) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new BoardError(415, "Send application/json.");
  }
  if (Number(request.headers.get("content-length")) > payloadLimit) throw new BoardError(413, "Document too large.");
  if (!request.body) throw new BoardError(400, "Send a signed request or quote.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > payloadLimit) {
        await reader.cancel();
        throw new BoardError(413, "Document too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== "object" || !("schema" in data) || !schemas.includes(data.schema as never)) {
      throw new BoardError(400, "This relay accepts only non-executable RFQs, signed solver quotes and curator awards.");
    }
    return data;
  } catch (error) {
    if (error instanceof BoardError) throw error;
    throw new BoardError(400, "Invalid JSON document.");
  } finally {
    reader.releaseLock();
  }
}

function reply(data: object, status = 200) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
  });
}

export function boardOriginAllowed(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true; // Server-to-server clients do not send browser Origin headers.
  try {
    const value = new URL(origin), internal = new URL(request.url);
    // Next.js may normalize request.url to localhost. Host is the authority the browser addressed.
    const host = request.headers.get("host")?.toLowerCase() ?? internal.host;
    return value.origin === origin && /^https?:$/.test(value.protocol) && value.host === host &&
      (value.protocol === internal.protocol || site === "same-origin");
  } catch { return false; }
}

export async function solverBoardRequest(request: Request, id?: string) {
  const writing = request.method === "POST";
  const open = !id && !writing && new URL(request.url).searchParams.get("open") === "1";
  if (!id && !writing && !open) return reply({ available: solverStoreConfigured() });
  let board: ReturnType<typeof openSolverBoard> | undefined;
  let occupied = false;
  try {
    if (!solverStoreConfigured()) throw new BoardError(503, "Relay unavailable. Use a portable request or quote.");
    const minute = Math.floor(Date.now()/60_000);
    if (quota.minute !== minute) quota = { minute, writes: 0, reads: 0, claims: 0 };
    if (writing && !boardOriginAllowed(request)) throw new BoardError(403, "Origin mismatch.");
    const mine = clientQuota(request, minute);
    const over = writing ? ++mine.writes > clientLimit.writes : ++mine.reads > clientLimit.reads;
    const sentKey = request.headers.get("x-vennor-create-key");
    const keyed = !!sentKey && /^[a-f0-9]{64}$/i.test(sentKey);
    // An over-cap caller never touches the room's bucket, so it cannot crowd out other solvers' quotes.
    if (over && !(writing && id && keyed)) throw new BoardError(429, limitMessage(request));
    if (id && !/^[0-9a-f]{48}$/.test(id)) throw new BoardError(404, "Unknown invite.");
    let reserved = false, counted = false;
    if (writing && id) {
      const claim = () => keyed && ++mine.claims <= clientLimit.claims && ++quota.claims <= claimLimit;
      // Over its cap, a caller pays for the key check before it may touch any room's bucket.
      if (over && !claim()) throw new BoardError(429, limitMessage(request));
      const previous = rooms.get(id);
      rooms.delete(id);
      const bucket = previous?.minute === minute ? previous : { minute, writes: 0, awards: 0 };
      rooms.set(id, bucket);
      if (rooms.size > roomLimit.entries) rooms.delete(rooms.keys().next().value!);
      const crowded = !over && ++bucket.writes > roomLimit.writes;
      const busyRoom = "This request is receiving too many submissions. Wait a minute and retry.";
      if (crowded && !claim()) throw new BoardError(429, busyRoom);
      if (over || crowded) {
        counted = true;
        if (++quota.writes > 90) throw new BoardError(429, "The relay is busy. Please retry.");
        reserved = await createdBy(id, sentKey!) && ++bucket.awards <= roomLimit.awards;
        if (!reserved) throw new BoardError(429, over ? limitMessage(request) : busyRoom);
      }
    }
    if ((writing && !counted && ++quota.writes > 90) || (!writing && ++quota.reads > 600) || (writing && verifying >= 8)) {
      throw new BoardError(429, "The relay is busy. Please retry.");
    }
    const createKey = sentKey ?? randomBytes(32).toString("hex");
    if (writing && !id && !/^[a-f0-9]{64}$/i.test(createKey)) throw new BoardError(400, "Invalid private creation key.");
    const body = !writing ? undefined : id
      ? await readBoardDocument(request, "vennor-quote/1", "vennor-award/1")
      : await readBoardDocument(request, "vennor-rfq/1");
    if (reserved && (body as { schema: string }).schema !== "vennor-award/1") throw new BoardError(429, limitMessage(request));
    const config = await workspaceDeployment();
    const m = config.manifest;
    const scope = [m.chainId, m.blockHash, m.clearinghouse].join("/");
    board = openSolverBoard(scope);
    const now = () => Math.floor(Date.now()/1000);
    if (open) {
      if (listing?.scope !== scope || Date.now() - listing.at > 5000) {
        const [requests, epochs] = await Promise.all([board.listOpen(now()), vaultEpochs(m.vaults.map(v => v.vault), m.chainId)]);
        // A settlement, deposit or withdrawal since signing moved the vault on: nobody can quote or settle that request.
        listing = { scope, at: Date.now(), requests: requests.filter(room => epochCurrent(room.intent, epochs)) };
      }
      const time = now();
      const domain = { name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse } as const;
      // nonce and flowId let a client drop rooms whose flow has already settled onchain.
      const keeper = (m as { keeper?: string }).keeper;
      return reply({ requests: listing.requests.filter(room => room.expires > time).map(({ intent, ...room }) => {
        const curator = m.vaults.find(v => v.vault.toLowerCase() === String(intent.vault).toLowerCase())?.curator;
        const marked = { ...room, keeper: keeperRoom(intent as unknown as Intent, curator, keeper) };
        try {
          return { ...marked, nonce: String(intent.nonce), positionEpoch: String(intent.positionEpoch), deadline: String(intent.deadline),
            flowId: hashFlowIntent(intent as unknown as Intent, domain) };
        } catch { return marked; }
      }) });
    }
    const room = id ? await board.read(id, now()) : undefined;
    if (!writing) {
      const { request: rfq, quotes, award, awardedTo, expired } = room!;
      const claim = request.headers.get("x-vennor-award-claim");
      // The award carries the curator's settlement signature, which any caller could use. Only its solver may read it.
      if (claim && award && !await claimedBy(id!, awardedTo!, claim)) {
        throw new BoardError(403, "This award belongs to another solver.");
      }
      return reply({ request: rfq, quotes, ...(awardedTo && { awardedTo }), ...(claim && award && { award }), ...(expired && { expired }) });
    }
    const awarding = (body as { schema: string }).schema === "vennor-award/1";
    if (room?.award) throw new BoardError(409, "This request has already been awarded.");

    // Reject malformed or foreign envelopes against the trusted manifest before any RPC verification.
    const wire: ExternalSolverDomain = { ...m, domain: {
      name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse,
    } };
    const { rfq, quote, award } = await validateSigned(async () => {
      const rfq = parseExternalRfq(room ? room.request : body, wire);
      if (!room) return { rfq };
      if (!awarding) return { rfq, quote: parseExternalQuote(body, rfq, wire) };
      const digest = String((body as { quoteDigest?: unknown }).quoteDigest).toLowerCase();
      const bid = room.bids.find(b => b.digest.toLowerCase() === digest);
      if (!bid) throw Error("Award names a quote this room does not hold.");
      // parseExternalAward reads only the signing venue (chain id and clearinghouse) of the deployment.
      return { rfq, quote: bid.quote, award: parseExternalAward(body, rfq, bid.quote, wire as VerifiedDeployment) };
    });
    if (verifying >= 8) throw new BoardError(429, "The relay is busy. Please retry.");
    verifying++;
    occupied = true;
    const transport = http(readRpcUrl(m.chainId), { batch: { batchSize: 16 }, timeout: 7000, retryCount: 1 });
    const client = createPublicClient({ cacheTime: 0, transport });
    const verified = await verifyDeployment(client, m);
    if (!verified.ok) throw new BoardError(503, "The relay could not verify its configured deployment.");
    const d = verified.value;
    if (id && quote && award) {
      await validateSigned(() => verifyExternalAward(client, d, rfq, quote, award));
      const awardedTo = await board.award(id, award, quote.solver, now());
      listing = undefined;
      return reply({ awardedTo }, 201);
    }
    if (id && quote) {
      const block = await validateSigned(() => verifyExternalQuote(client, d, rfq, quote));
      const time = now();
      const expiry = roomExpiry(quote.expiresAt, block.timestamp, time);
      const quoteDigest = await board.addQuote(id, quote, externalQuoteDigest(quote, d), expiry, time);
      listing = undefined;
      return reply({ quoteDigest }, 201);
    }
    const block = await validateSigned(() => verifyExternalRfq(client, d, rfq));
    const time = now();
    const expiry = roomExpiry(rfq.intent.deadline, block.timestamp, time);
    const created = await board.create(rfq, expiry, time, createKey, request.headers.get("x-vennor-public") === "1");
    listing = undefined;
    return reply({ id: created }, 201);
  } catch (error) {
    return error instanceof BoardError
      ? reply({ error: error.message }, error.status)
      : reply({ error: "The relay is unavailable. Retry or use the portable handoff." }, 503);
  } finally {
    if (occupied) verifying--;
    board?.close();
  }
}

// viem errors can include private RPC configuration. Return only a public validation message.
async function validateSigned<T>(check: () => Promise<T>) {
  try { return await check(); }
  catch { throw new BoardError(422, "Signature, deployment, deadline or signed terms could not be verified."); }
}
