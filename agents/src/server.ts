import { type Hash, isAddress, isHash, isUint, type VerifiedDeployment } from "@vennor/sdk";
import type { ReceiptIndex } from "./indexer";
import type { RequestDirectory } from "./store";

type ReadModel = Pick<ReceiptIndex, "cursor" | "receipts" | "receipt" | "vault" | "requests" | "request">;
type Page = { limit: number; offset: number };

function page(params: URLSearchParams): Page | null {
  if (
    [...params.keys()].some((key) => !["limit", "offset"].includes(key) || params.getAll(key).length !== 1)
  ) return null;
  const limit = params.get("limit") ?? "50", offset = params.get("offset") ?? "0";
  if (!isUint(limit, 32) || !isUint(offset, 32) || Number(limit) < 1 || Number(limit) > 100) return null;
  return { limit: Number(limit), offset: Number(offset) };
}

export type PendingLookup = (hash: Hash) => Promise<"pending" | "awaiting-index" | null>;

/** Serve indexed observations. The optional lookup exposes only a transaction confirmation state. */
export function receiptHandler(
  deployment: VerifiedDeployment,
  sourceRevision: string,
  index: ReadModel,
  directory?: Pick<RequestDirectory, "entries" | "decisions">,
  syncState: () => string = () => "synced",
  lookup?: PendingLookup,
) {
  const {
    chainId,
    clearinghouse,
    buildId,
    poolId,
    hook,
    manager,
    oracle,
    currencies,
    decimals,
    vaults,
    blockHash,
  } = deployment;
  const identity = {
    chainId,
    clearinghouse,
    buildId,
    poolId,
    hook,
    manager,
    oracle,
    currencies,
    decimals,
    sourceRevision,
    anchorHash: blockHash,
  };
  return async (request: Request): Promise<Response> => {
    const headers = {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body, (_, v) => typeof v === "bigint" ? v.toString() : v), {
        status,
        headers,
      });
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { ...headers, allow: "GET" } });
    }
    try {
      const url = new URL(request.url);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        return json({ error: "loopback-host-required" }, 403);
      }
      const parts = url.pathname.split("/").slice(1);
      if (parts[0] !== "v1") return json({ error: "not-found" }, 404);
      const [, group, key, nonce] = parts;
      const pagination = page(url.searchParams);
      if (
        !pagination ||
        (url.search && (parts.length !== 2 || !["receipts", "requests", "decisions"].includes(group)))
      ) {
        return json({ error: "invalid-query" }, 400);
      }
      const context = { cursor: index.cursor(), syncState: syncState() };
      const found = (data: unknown) =>
        data == null ? json({ error: "not-found", ...context }, 404) : json({ data, ...context });
      if (group === "deployment" && parts.length === 2) return found(identity);
      if (group === "vaults" && parts.length <= 3) {
        const result = vaults.filter((v) => key === undefined || v.vault.toLowerCase() === key.toLowerCase())
          .map((v) => ({ ...v, indexedActivity: index.vault(v.vault) }));
        return found(key === undefined ? result : result[0]);
      }
      if (group === "receipts") {
        if (parts.length === 2) return found(index.receipts(pagination));
        if (parts.length === 3 && isHash(key)) {
          const receipt = index.receipt(key);
          if (receipt) return found(receipt);
          const status = await lookup?.(key);
          if (status) {
            return json(
              { data: { transactionHash: key, chainId, confirmationStatus: status }, ...context },
              202,
            );
          }
          return found(null);
        }
      }
      if (group === "decisions" && parts.length === 2) {
        return found({ operator: directory?.decisions(pagination.limit, pagination.offset) ?? null });
      }
      if (group === "requests") {
        const local = (id: string | null) =>
          directory?.entries(pagination.limit, pagination.offset, id).map((record) => {
            const disposition = index.request(record.vault, record.nonce);
            return {
              ...record,
              nonceDisposition: disposition,
              settlementMatchesIntent: disposition?.status === "settled" && disposition.intentDigest
                ? disposition.intentDigest.toLowerCase() === record.intentDigest.toLowerCase()
                : null,
            };
          });
        if (parts.length === 2) {
          return found({ onchain: index.requests(pagination), operator: local(null) ?? null });
        }
        if (parts.length === 3) return found(local(decodeURIComponent(key))?.[0]);
        if (parts.length === 4 && isAddress(key) && isUint(nonce)) return found(index.request(key, nonce));
      }
      return json({ error: "not-found" }, 404);
    } catch {
      return json({ error: "indexed-read-unavailable" }, 503);
    }
  };
}

export function serveReceipts(fetch: ReturnType<typeof receiptHandler>, port = 8787) {
  return Bun.serve({ hostname: "127.0.0.1", port, fetch });
}
