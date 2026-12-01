import { formatUnits, parseUnits } from "viem";

export const tapeFileBytes = 65536;
const requestLimit = 64;

interface TapeRequest {
  id: string;
  side: "buy" | "sell";
  size: bigint;
  price: bigint;
  start: number;
  end: number;
}

export interface VaultTape {
  origin: "synthetic" | "operator";
  chainId: string;
  poolId: string;
  vault: string;
  asOf: number;
  requests: TapeRequest[];
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected a JSON object.");
  return value as Record<string, unknown>;
}

function alias(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw Error(`${label} needs a 1–64 character alias using letters, numbers, dots, dashes or underscores.`);
  }
  return value;
}

function decimal(value: unknown, decimals: number, label: string): bigint {
  if (typeof value === "string" && value.length <= 80 && /^\d+(?:\.\d+)?$/.test(value) &&
      (value.split(".")[1]?.length ?? 0) <= decimals) {
    const atoms = parseUnits(value, decimals);
    if (atoms > 0n && atoms < 2n ** 256n) return atoms;
  }
  throw Error(`${label} must be a positive decimal string with up to ${decimals} decimal places.`);
}

function utc(value: unknown, label: string): number {
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    const timestamp = Date.parse(value);
    const canonical = value.includes(".") ? value : value.replace("Z", ".000Z");
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === canonical) return timestamp;
  }
  throw Error(`${label} must be a valid UTC instant ending in Z, with optional millisecond precision.`);
}

function request(value: unknown, index: number): TapeRequest {
  const item = object(value);
  const id = alias(item.id, `Request ${index + 1} ID`);
  if (item.side !== "buy" && item.side !== "sell") throw Error(`${id}: choose buy or sell for side.`);
  const start = utc(item.readyAtUtc, id + " readyAtUtc");
  const expiry = utc(item.expiresAtUtc, id + " expiresAtUtc");
  if (expiry <= start) throw Error(`${id}: expiry must follow readiness.`);
  const wait = item.maxWaitSeconds;
  if (wait !== undefined && (typeof wait !== "number" || !Number.isSafeInteger(wait) || wait < 0)) {
    throw Error(`${id}: maxWaitSeconds must be a nonnegative whole number.`);
  }
  return {
    id, side: item.side,
    size: decimal(item.sizeWeth, 18, id + " sizeWeth"),
    price: decimal(item.limitUsdcPerWeth, 6, id + " limitUsdcPerWeth"),
    start, end: start + Math.min(expiry - start, wait === undefined ? Infinity : wait * 1000),
  };
}

export function readTape(value: unknown, openedAtUtc?: string): VaultTape {
  const tape = object(value);
  if (tape.schema !== "vennor.overlap-tape.v1") throw Error("Use a Vennor request tape from the templates.");
  if (tape.origin !== "operator" && tape.origin !== "synthetic") throw Error("Set origin to operator or synthetic.");
  if (tape.origin === "operator" && openedAtUtc === undefined) throw Error("Operator tapes require a file-open time.");
  if (openedAtUtc === undefined && tape.observedThroughUtc === undefined) throw Error("Provide the tape's observation cutoff.");
  const asOf = Math.min(
    openedAtUtc === undefined ? Infinity : utc(openedAtUtc, "File-open time"),
    tape.observedThroughUtc === undefined ? Infinity : utc(tape.observedThroughUtc, "observedThroughUtc"),
  );
  if (typeof tape.chainId !== "string" || !/^[1-9]\d{0,77}$/.test(tape.chainId) || BigInt(tape.chainId) >= 2n ** 256n) {
    throw Error("chainId must be a positive integer string.");
  }
  if (typeof tape.poolId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(tape.poolId)) throw Error("Enter the 32-byte v4 pool ID.");
  if (tape.base !== "WETH" || tape.quote !== "USDC") throw Error("These tapes support WETH as base and USDC as quote.");
  const vault = alias(tape.vault, "Vault");
  if (!Array.isArray(tape.requests) || tape.requests.length > requestLimit) throw Error(`Provide an array of up to ${requestLimit} requests.`);
  const requests = tape.requests.map(request);
  if (new Set(requests.map(r => r.id)).size !== requests.length) throw Error("Request IDs must be unique within a vault.");
  return { origin: tape.origin, chainId: tape.chainId, poolId: tape.poolId.toLowerCase(), vault, asOf, requests };
}

interface Candidate {
  sellerVault: string;
  sellerRequest: string;
  buyerVault: string;
  buyerRequest: string;
  maxSizeWeth: string;
  minUsdcPerWeth: string;
  maxUsdcPerWeth: string;
  fromUtc: string;
  untilUtc: string;
}

export function findOverlap(a: VaultTape, b: VaultTape) {
  if (a.chainId !== b.chainId || a.poolId !== b.poolId) throw Error("Both tapes must identify the same chain and v4 pool.");
  if (a.vault.toLowerCase() === b.vault.toLowerCase()) throw Error("Give the two vaults distinct aliases.");
  const asOf = Math.min(a.asOf, b.asOf);
  const readyA = a.requests.filter(request => request.start < asOf);
  const readyB = b.requests.filter(request => request.start < asOf);
  const candidates: Candidate[] = [];
  const seenA = new Set<string>(), seenB = new Set<string>();
  for (const left of readyA) {
    for (const right of readyB) {
      if (left.side === right.side) continue;
      const from = Math.max(left.start, right.start), until = Math.min(left.end, right.end, asOf);
      const [sell, buy] = left.side === "sell" ? [left, right] : [right, left];
      if (from >= until || sell.price > buy.price) continue;
      seenA.add(left.id);
      seenB.add(right.id);
      candidates.push({
        sellerVault: left.side === "sell" ? a.vault : b.vault, sellerRequest: sell.id,
        buyerVault: left.side === "buy" ? a.vault : b.vault, buyerRequest: buy.id,
        maxSizeWeth: formatUnits(sell.size < buy.size ? sell.size : buy.size, 18),
        minUsdcPerWeth: formatUnits(sell.price, 6), maxUsdcPerWeth: formatUnits(buy.price, 6),
        fromUtc: new Date(from).toISOString(), untilUtc: new Date(until).toISOString(),
      });
    }
  }
  candidates.sort((left, right) => left.fromUtc.localeCompare(right.fromUtc) || left.untilUtc.localeCompare(right.untilUtc));
  return {
    schema: "vennor.overlap-result.v1",
    asOfUtc: new Date(asOf).toISOString(),
    provenance: a.origin === b.origin ? a.origin : "mixed",
    interpretation: "Positive-duration overlaps of stated price limits and half-open UTC time windows. Pairs can share requests. Executions, firm quotes and net gains are unobserved.",
    chainId: a.chainId, poolId: a.poolId, base: "WETH", quote: "USDC",
    vaults: [
      { vault: a.vault, origin: a.origin, total: a.requests.length, readyBeforeCutoff: readyA.length, withCandidate: seenA.size },
      { vault: b.vault, origin: b.origin, total: b.requests.length, readyBeforeCutoff: readyB.length, withCandidate: seenB.size },
    ],
    candidates,
  };
}
