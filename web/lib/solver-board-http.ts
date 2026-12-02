import { randomBytes } from "node:crypto";
import { createPublicClient, http } from "viem";
import {
  externalQuoteDigest, parseExternalQuote, parseExternalRfq, type ExternalSolverDomain,
  verifyDeployment, verifyExternalQuote, verifyExternalRfq,
} from "@vennor/sdk";
import { workspaceDeployment } from "./deployment";
import { readRpcUrl } from "./pair-observer";
import { BoardError, openSolverBoard, roomExpiry, solverStoreConfigured } from "./solver-board-store";

const payloadLimit = 12 * 1024;
let quota = { minute: 0, writes: 0, reads: 0 };
let verifying = 0;
export async function readBoardDocument(request: Request, schema: "vennor-rfq/1" | "vennor-quote/1") {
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
    if (!data || typeof data !== "object" || !("schema" in data) || data.schema !== schema) {
      throw new BoardError(400, "This relay accepts only non-executable RFQs and signed solver quotes.");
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
  if (!id && !writing) return reply({ available: solverStoreConfigured() });
  let board: ReturnType<typeof openSolverBoard> | undefined;
  let occupied = false;
  try {
    if (!solverStoreConfigured()) throw new BoardError(503, "Relay unavailable. Use a portable request or quote.");
    const minute = Math.floor(Date.now()/60_000);
    if (quota.minute !== minute) quota = { minute, writes: 0, reads: 0 };
    if (id && !/^[0-9a-f]{48}$/.test(id)) throw new BoardError(404, "Unknown invite.");
    if (writing && !boardOriginAllowed(request)) throw new BoardError(403, "Origin mismatch.");
    if ((writing && ++quota.writes > 90) || (!writing && ++quota.reads > 600) || (writing && verifying >= 8)) {
      throw new BoardError(429, "The relay is busy. Please retry.");
    }
    const createKey = request.headers.get("x-vennor-create-key") ?? randomBytes(32).toString("hex");
    if (writing && !id && !/^[a-f0-9]{64}$/i.test(createKey)) throw new BoardError(400, "Invalid private creation key.");
    const body = writing ? await readBoardDocument(request, id ? "vennor-quote/1" : "vennor-rfq/1") : undefined;
    const config = await workspaceDeployment();
    const m = config.manifest;
    board = openSolverBoard([m.chainId, m.blockHash, m.clearinghouse].join("/"));
    const now = () => Math.floor(Date.now()/1000);
    const room = id ? await board.read(id, now()) : undefined;
    if (!writing) return reply(room!);

    // Reject malformed or foreign envelopes against the trusted manifest before any RPC verification.
    const wire: ExternalSolverDomain = { ...m, domain: {
      name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse,
    } };
    const { rfq, quote } = await validateSigned(async () => {
      const rfq = parseExternalRfq(room ? room.request : body, wire);
      const quote = room ? parseExternalQuote(body, rfq, wire) : undefined;
      return { rfq, quote };
    });
    if (verifying >= 8) throw new BoardError(429, "The relay is busy. Please retry.");
    verifying++;
    occupied = true;
    const transport = http(readRpcUrl(m.chainId), { batch: { batchSize: 16 }, timeout: 7000, retryCount: 1 });
    const client = createPublicClient({ cacheTime: 0, transport });
    const verified = await verifyDeployment(client, m);
    if (!verified.ok) throw new BoardError(503, "The relay could not verify its configured deployment.");
    const d = verified.value;
    if (id && quote) {
      const block = await validateSigned(() => verifyExternalQuote(client, d, rfq, quote));
      const time = now();
      const expiry = roomExpiry(quote.expiresAt, block.timestamp, time);
      const quoteDigest = await board.addQuote(id, quote, externalQuoteDigest(quote, d), expiry, time);
      return reply({ quoteDigest }, 201);
    }
    const block = await validateSigned(() => verifyExternalRfq(client, d, rfq));
    const time = now();
    const expiry = roomExpiry(rfq.intent.deadline, block.timestamp, time);
    return reply({ id: await board.create(rfq, expiry, time, createKey) }, 201);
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
