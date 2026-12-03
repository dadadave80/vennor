import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import type { ExternalAward, ExternalQuote, ExternalRfq } from "@vennor/sdk";

export class BoardError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type Bid = { digest: string; quote: ExternalQuote; expires: number };
type Room = {
  id: string; creator: string; expires: number; request: ExternalRfq; bids: Bid[];
  public?: boolean; award?: ExternalAward; awardedTo?: string;
};
const shards = "0123456789abcdef".split("");
// The offer per unit of the sale left when quoted, compared without division.
const beats = (a: ExternalQuote, b: ExternalQuote) =>
  BigInt(a.offeredBuy) * BigInt(b.remainingSell) > BigInt(b.offeredBuy) * BigInt(a.remainingSell);
type Shard = { rooms: Room[]; revision: string };
/**
 * An awarded room stays readable this long after it expires, so its curator can still find the settlement. It is no
 * longer than the desk's settlement lookup reaches back (1,000 blocks).
 */
const awardGrace = 900;
const kept = (room: Room, now: number) => room.expires > now || (!!room.award && room.expires + awardGrace > now);
type Cells = {
  read(key: string): Promise<Shard | null>;
  replace(key: string, rooms: Room[], revision?: string): Promise<boolean>;
  close(): void;
};

export function solverStoreConfigured(env: Record<string, string | undefined> = process.env) {
  if (env.BLOB_READ_WRITE_TOKEN) return true;
  // Vercel's function filesystem is ephemeral and cannot share a SQLite file across instances.
  return !env.VERCEL && !!env.VENNOR_SOLVER_DB && isAbsolute(env.VENNOR_SOLVER_DB);
}

export function roomExpiry(deadline: string, chainTime: string, now: number) {
  const remaining = BigInt(deadline) - BigInt(chainTime);
  if (remaining <= 0n) throw new BoardError(410, "These terms have expired.");
  return now + Number(remaining > 86_400n ? 86_400n : remaining);
}

export function openSolverBoard(scope: string, env: Record<string, string | undefined> = process.env) {
  if (!solverStoreConfigured(env)) throw new BoardError(503, "Relay unavailable. Share the request or quote as a file.");
  if (env.BLOB_READ_WRITE_TOKEN) {
    const token = env.BLOB_READ_WRITE_TOKEN;
    return new SolverBoard({
      async read(key) {
        const result = await get(key, { access: "private", token, useCache: false });
        if (!result) return null;
        if (result.statusCode !== 200 || !result.stream) throw new Error("Private storage read failed");
        return { rooms: await new Response(result.stream).json(), revision: result.blob.etag };
      },
      async replace(key, rooms, revision) {
        try {
          await put(key, JSON.stringify(rooms), {
            access: "private", token, addRandomSuffix: false, allowOverwrite: !!revision, ifMatch: revision,
            contentType: "application/json", ttlDays: 1,
          });
          return true;
        } catch (error) {
          if (error instanceof BlobPreconditionFailedError) return false;
          // A simultaneous first write can report a regular already-exists error.
          if (!revision && error instanceof Error && /already exists|allowOverwrite/i.test(error.message)) return false;
          throw error;
        }
      },
      close() {},
    }, scope, token);
  }

  const path = env.VENNOR_SOLVER_DB!;
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS solver_shards (key TEXT PRIMARY KEY, version TEXT NOT NULL, data TEXT NOT NULL, until INTEGER NOT NULL);");
    db.exec("CREATE TABLE IF NOT EXISTS solver_invite_secret (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL);");
    db.prepare("INSERT OR IGNORE INTO solver_invite_secret VALUES(1,?)").run(randomBytes(32).toString("hex"));
    const secret = String(db.prepare("SELECT secret FROM solver_invite_secret WHERE id=1").get()!.secret);
    db.prepare("DELETE FROM solver_shards WHERE until <= ?").run(Math.floor(Date.now()/1000));
    return new SolverBoard({
      async read(key) {
        const row = db.prepare("SELECT version,data FROM solver_shards WHERE key=?").get(key);
        return row ? { rooms: JSON.parse(String(row.data)), revision: String(row.version) } : null;
      },
      async replace(key, rooms, revision) {
        const next = randomBytes(16).toString("hex");
        const data = JSON.stringify(rooms), until = Math.max(...rooms.map(room => room.expires + (room.award ? awardGrace : 0)));
        const result = revision
          ? db.prepare("UPDATE solver_shards SET version=?,data=?,until=? WHERE key=? AND version=?")
            .run(next, data, until, key, revision)
          : db.prepare("INSERT OR IGNORE INTO solver_shards VALUES (?,?,?,?)").run(key, next, data, until);
        return Number(result.changes) === 1;
      },
      close() { db.close(); },
    }, scope, secret);
  } catch (error) {
    db.close();
    throw error;
  }
}

export class SolverBoard {
  private prefix: string;
  constructor(private cells: Cells, scope: string, private secret: string) {
    this.prefix = "vennor-solver-rfq/v1/" + createHash("sha256").update(scope).digest("hex") + "/";
  }
  close() { this.cells.close(); }

  private tag(nonce: string) {
    return createHmac("sha256", this.secret).update(this.prefix + nonce).digest("hex").slice(0, 24);
  }
  private checkInvite(id: string) {
    if (!/^[a-f0-9]{48}$/.test(id) ||
        !timingSafeEqual(Buffer.from(id.slice(24)), Buffer.from(this.tag(id.slice(0, 24))))) {
      throw new BoardError(404, "Invite not found on this deployment.");
    }
  }

  // One conditional write commits the request and its bids. Fixed shards bound storage on each deployment.
  private async change<T>(shard: string, now: number, work: (rooms: Room[]) => { result: T; changed: boolean }) {
    const key = this.prefix + shard + ".json";
    for (let attempt = 0; attempt < 5; attempt++) {
      const stored = await this.cells.read(key);
      const rooms = (stored?.rooms ?? []).filter(room => kept(room, now));
      const { result, changed } = work(rooms);
      if (!changed) return result;
      if (Buffer.byteLength(JSON.stringify(rooms)) > 1024 * 1024) {
        throw new BoardError(429, "Relay capacity reached. Share the signed document as a file.");
      }
      if (await this.cells.replace(key, rooms, stored?.revision)) return result;
    }
    throw new BoardError(409, "Another submission arrived at the same time. Retry this request.");
  }

  create(request: ExternalRfq, expires: number, now: number, createKey: string, listed = false) {
    const shard = request.intentDigest.slice(2, 3).toLowerCase();
    const creator = createHash("sha256").update(createKey).digest("hex");
    return this.change(shard, now, rooms => {
      const old = rooms.find(room => room.request.intentDigest === request.intentDigest);
      if (old) {
        if (old.creator !== creator) throw new BoardError(409, "This request already has a private invite.");
        if (listed && !old.public) {
          old.public = true;
          return { result: old.id, changed: true };
        }
        return { result: old.id, changed: false };
      }
      if (rooms.length >= 16) throw new BoardError(429, "Relay capacity reached. Share the request as a file.");
      const nonce = shard + randomBytes(12).toString("hex").slice(1);
      const id = nonce + this.tag(nonce);
      rooms.push({ id, creator, expires, request, bids: [], ...(listed && { public: true }) });
      return { result: id, changed: true };
    });
  }

  async read(id: string, now: number) {
    this.checkInvite(id);
    const cell = await this.cells.read(this.prefix + id[0] + ".json");
    const room = cell?.rooms.find(r => r.id === id);
    // The id carries this relay's own tag, so the room existed: it expired and was cleared.
    if (!room) throw new BoardError(410, "This request has expired.");
    if (!kept(room, now)) throw new BoardError(410, "This invite has expired.");
    // The awarded quote stays readable after its own expiry: the curator matches the settlement against it.
    const bids = room.bids.filter(b => b.expires > now || b.digest.toLowerCase() === String(room.award?.quoteDigest).toLowerCase());
    return { request: room.request, quotes: bids.map(b => b.quote), bids, award: room.award, awardedTo: room.awardedTo,
      creator: room.creator, expired: room.expires <= now };
  }

  /** Public, unexpired rooms only. Private invites are never listed. */
  async listOpen(now: number) {
    const cells = await Promise.all(shards.map(shard => this.cells.read(this.prefix + shard + ".json")));
    return cells.flatMap(cell => cell?.rooms ?? []).filter(room => room.public && room.expires > now).map(room => ({
      id: room.id, vault: room.request.intent.vault, sellToken0: room.request.intent.sellToken0,
      sellAmount: room.request.intent.sellAmount, expires: room.expires, intent: room.request.intent,
      bids: room.bids.filter(b => b.expires > now).length, ...(room.awardedTo && { awardedTo: room.awardedTo }),
    }));
  }

  /** Stores the curator's verified award once. The caller verifies it against this room's request and bid. */
  async award(id: string, award: ExternalAward, solver: string, now: number) {
    this.checkInvite(id);
    return this.change(id[0], now, rooms => {
      const room = rooms.find(r => r.id === id);
      if (!room) throw new BoardError(410, "This invite has expired.");
      if (room.award) throw new BoardError(409, "This request has already been awarded.");
      room.award = award;
      room.awardedTo = solver;
      return { result: solver, changed: true };
    });
  }

  async addQuote(id: string, quote: ExternalQuote, digest: string, expires: number, now: number) {
    this.checkInvite(id);
    return this.change(id[0], now, rooms => {
      const room = rooms.find(r => r.id === id);
      if (!room) throw new BoardError(410, "This invite has expired.");
      if (room.request.intentDigest !== quote.intentDigest) throw new BoardError(422, "Quote belongs to another request.");
      if (room.award) throw new BoardError(409, "This request has already been awarded.");
      room.bids = room.bids.filter(b => b.expires > now);
      if (room.bids.some(b => b.digest === digest)) return { result: digest, changed: false };
      if (room.bids.filter(b => b.quote.solver.toLowerCase() === quote.solver.toLowerCase()).length >= 8) {
        throw new BoardError(429, "This invite has reached its active quote limit.");
      }
      if (room.bids.length >= 64) {
        const lowest = room.bids.reduce((low, b) => beats(low.quote, b.quote) ? b : low);
        if (!beats(quote, lowest.quote)) throw new BoardError(409, "Room full; your offer is below the current lowest.");
        room.bids.splice(room.bids.indexOf(lowest), 1);
      }
      room.bids.push({ digest, quote, expires: Math.min(expires, room.expires) });
      return { result: digest, changed: true };
    });
  }
}
