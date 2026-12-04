import { getAddress, isAddress, isAddressEqual, isHash, type Address, type Hash, type PublicClient } from "viem";
import {
  historyEventId, historyPageSize, historyPosition, historyStartBlock, parseHistoryCursor, readHistoryJson,
  type HistoryFetcher, type RunsPage, type WorkspaceRunRow,
} from "./workspace-history";
import type { RunDeployment } from "./workspace-run";

const walletRunsQuery = `query WalletRuns($where: WorkspaceRebalance_filter!, $pair: ID!) {
  workspaceRebalances(first: ${historyPageSize + 1}, orderBy: position, orderDirection: desc, where: $where) {
    id caller runner batchId transactionHash blockNumber blockHash timestamp logIndex position
  }
  pair(id: $pair) { id chainId manifestHash clearinghouse runner }
  _meta { deployment hasIndexingErrors block { number hash timestamp } }
}`;

// Pinned to the demo manifest so a provider cannot select another pair's data.
const demoManifestHash = "0xdfbc1b7652a012beac448ea9c2236abd11036fd257243f786a500d831ae83dc3";
type SubgraphConfig = { url: URL; deployment: string; authorization?: string };
type SubgraphRpc = Pick<PublicClient, "getChainId" | "getBlock">;
type BlockClaim = { hash: Hash; timestamp: bigint };
const unavailable = () => Error("Subgraph history is unavailable.");

export function readSubgraphConfig(env: Readonly<Record<string, string | undefined>> = process.env): SubgraphConfig | null {
  const configured = env.VENNOR_SUBGRAPH_URL?.trim();
  if (!configured) return null;
  const url = new URL(configured);
  const loopback = env.NODE_ENV === "development" && url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const deployment = env.VENNOR_SUBGRAPH_DEPLOYMENT?.trim();
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.hash ||
      !deployment || !/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{19,127})$/.test(deployment)) throw unavailable();
  const authorization = env.VENNOR_SUBGRAPH_AUTHORIZATION?.trim();
  return { url, deployment, authorization };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}

function sameAddress(value: unknown, expected: Address) {
  return typeof value === "string" && isAddress(value) && isAddressEqual(value, expected);
}

function hash(value: unknown): Hash {
  if (typeof value !== "string" || !isHash(value)) throw unavailable();
  return value.toLowerCase() as Hash;
}

function unsignedNumber(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw unavailable();
  return BigInt(value);
}

function decimal(value: unknown) {
  if (typeof value !== "string") throw unavailable();
  return parseHistoryCursor(value)!;
}

export async function subgraphRuns(caller: Address, before: bigint | undefined,
  target: Pick<RunDeployment, "runner" | "clearinghouse">, rpc: SubgraphRpc,
  config: SubgraphConfig, fetcher: HistoryFetcher = fetch): Promise<RunsPage> {
  const where = { caller: caller.toLowerCase(), runner: target.runner.toLowerCase(),
    ...(before === undefined ? {} : { position_lt: String(before) }) };
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.authorization) headers.authorization = config.authorization;
  const response = await fetcher(config.url, {
    method: "POST", redirect: "error", cache: "no-store", headers, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ query: walletRunsQuery, variables: { where, pair: target.clearinghouse.toLowerCase() } }),
  });
  const envelope = object(await readHistoryJson(response));
  if (envelope.errors !== undefined && (!Array.isArray(envelope.errors) || envelope.errors.length)) throw unavailable();
  const data = object(envelope.data);
  const pair = object(data.pair), meta = object(data._meta), indexed = object(meta.block);
  if (!sameAddress(pair.id, target.clearinghouse) || !sameAddress(pair.clearinghouse, target.clearinghouse) ||
      !sameAddress(pair.runner, target.runner) || pair.chainId !== "1301" || pair.manifestHash !== demoManifestHash ||
      meta.deployment !== config.deployment || meta.hasIndexingErrors !== false ||
      !Array.isArray(data.workspaceRebalances) || data.workspaceRebalances.length > historyPageSize + 1) throw unavailable();
  const indexedBlock = unsignedNumber(indexed.number);
  if (indexedBlock < historyStartBlock) throw unavailable();

  // Each unique block is checked once, including the provider watermark on an empty page.
  const claims = new Map<bigint, BlockClaim>([[indexedBlock, { hash: hash(indexed.hash), timestamp: unsignedNumber(indexed.timestamp) }]]);
  const ids = new Set<string>();
  let upperPosition = before;
  const validated = data.workspaceRebalances.map((value): WorkspaceRunRow => {
    const row = object(value);
    const block = decimal(row.blockNumber), index = decimal(row.logIndex), timestamp = decimal(row.timestamp);
    const blockHash = hash(row.blockHash), transactionHash = hash(row.transactionHash), batchId = hash(row.batchId);
    const id = historyEventId(transactionHash, index), position = historyPosition(block, index);
    if (!sameAddress(row.caller, caller) || !sameAddress(row.runner, target.runner) || row.id !== id || ids.has(id) ||
        block < historyStartBlock || block > indexedBlock || row.position !== String(position) ||
        (upperPosition !== undefined && position >= upperPosition)) throw unavailable();
    ids.add(id);
    upperPosition = position;
    const known = claims.get(block);
    if (known && (known.hash !== blockHash || known.timestamp !== timestamp)) throw unavailable();
    claims.set(block, { hash: blockHash, timestamp });
    return { id, transactionHash, caller: getAddress(caller), batchId, blockNumber: String(block), blockHash,
      timestamp: String(timestamp), logIndex: String(index), position: String(position) };
  });
  const [chainId] = await Promise.all([rpc.getChainId(), ...[...claims].map(async ([blockNumber, claim]) => {
    const header = await rpc.getBlock({ blockNumber });
    if (header.number !== blockNumber || header.hash?.toLowerCase() !== claim.hash ||
        header.timestamp !== claim.timestamp) throw unavailable();
  })]);
  if (chainId !== 1301) throw unavailable();
  const rows = validated.slice(0, historyPageSize);
  const cursorBlock = before === undefined ? indexedBlock : before >> 32n;
  const coveredThrough = cursorBlock > indexedBlock ? indexedBlock : cursorBlock < historyStartBlock ? historyStartBlock : cursorBlock;
  return { rows, nextCursor: validated.length > historyPageSize ? rows[historyPageSize - 1].position : null,
    index: { source: "subgraph", state: "ready", deployment: config.deployment, indexedBlock: String(indexedBlock),
      coveredFrom: String(historyStartBlock), coveredThrough: String(coveredThrough) } };
}
