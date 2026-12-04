import { decodeEventLog, getAddress, getAbiItem, isAddress, isAddressEqual, isHash, pad, toEventSelector,
  type Address, type Hash, type PublicClient } from "viem";
import { explorer } from "./chain";
import { runAbi } from "./workspace-run";

export type WorkspaceRunRow = {
  id: string; transactionHash: Hash; caller: Address; batchId: Hash; blockNumber: string;
  blockHash: Hash; timestamp: string; logIndex: string; position: string;
};
export type RunsPage = {
  rows: WorkspaceRunRow[];
  nextCursor: string | null;
  index: { source: "blockscout" | "subgraph"; state: "ready" | "catching-up" | "partial";
    deployment: string | null; indexedBlock: string | null; coveredFrom: string; coveredThrough: string };
};

type HistoryRpc = Pick<PublicClient, "getChainId" | "getBlockNumber" | "getBlock" | "getTransactionReceipt">;
export type HistoryFetcher = (url: URL, init: RequestInit) => Promise<Response>;
export const historyStartBlock = 69_472_419n;
export const historyPageSize = 25;
const maxBytes = 512 * 1024;
const event = getAbiItem({ abi: runAbi, name: "Rebalanced" });
const signature = toEventSelector(event);
const unavailable = () => Error("Workspace history is unavailable.");
const hash = (v: unknown): v is Hash => typeof v === "string" && isHash(v);

export function parseHistoryCursor(value: string | null) {
  if (value === null) return undefined;
  if (!/^(0|[1-9][0-9]{0,38})$/.test(value)) throw Error("Invalid history cursor.");
  return BigInt(value);
}

export function historyEventId(transactionHash: Hash, index: bigint) {
  if (index < 0n || index >= 2n ** 31n) throw unavailable();
  // graph-ts Bytes.concatI32 appends four bytes in little-endian order.
  const suffix = Buffer.alloc(4);
  suffix.writeInt32LE(Number(index));
  return transactionHash.toLowerCase() + suffix.toString("hex");
}

export function historyPosition(block: bigint, index: bigint) {
  return (block << 32n) + index;
}

function hexInteger(value: unknown) {
  if (typeof value !== "string" || !/^0x[\da-f]{1,24}$/i.test(value)) throw unavailable();
  return BigInt(value);
}

function decodeRow(raw: unknown, runner: Address, caller: Address, from: bigint, to: bigint) {
  if (typeof raw !== "object" || !raw) throw unavailable();
  const log = raw as Record<string, unknown>;
  if (typeof log.address !== "string" || !isAddress(log.address) || !isAddressEqual(log.address, runner) ||
      !hash(log.transactionHash) || !hash(log.data) || !Array.isArray(log.topics)) throw unavailable();
  const topics = log.topics;
  if (!(topics.length === 3 || topics.length === 4 && topics[3] === null) || topics[0] !== signature ||
      topics[1] !== pad(caller.toLowerCase() as Address) || !hash(topics[2]) || !/^0x0{63}[01]$/.test(log.data)) throw unavailable();
  const eventTopics: [Hash, Hash, Hash] = [topics[0], topics[1], topics[2]];
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: eventTopics, strict: true });
  const block = hexInteger(log.blockNumber), index = hexInteger(log.logIndex);
  if (!isAddressEqual(args.caller, caller) || block < from || block > to) throw unavailable();
  const transactionHash = log.transactionHash.toLowerCase() as Hash;
  const row = { id: historyEventId(transactionHash, index), transactionHash, caller: getAddress(args.caller),
    batchId: args.batchId, blockNumber: String(block), timestamp: String(hexInteger(log.timeStamp)),
    logIndex: String(index), position: String(historyPosition(block, index)) };
  return { row, topics: eventTopics, data: log.data };
}

export async function readHistoryJson(res: Response): Promise<unknown> {
  if (!res.ok || !res.body) throw unavailable();
  const reader = res.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); return undefined; }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// A 1,000-row v1 result has no continuation marker. Oversized responses also require a narrower range.
async function rangeLogs(url: URL, fetcher: HistoryFetcher, signal: AbortSignal): Promise<unknown[] | null> {
  const json = await readHistoryJson(await fetcher(url, { cache: "no-store", redirect: "error", signal }));
  if (json === undefined) return null;
  if (!json || typeof json !== "object") throw unavailable();
  const body = json as Record<string, unknown>;
  if (!Array.isArray(body.result)) throw unavailable();
  if (body.status === "0" && body.message === "No logs found" && !body.result.length) return [];
  if (body.status !== "1" || body.message !== "OK" || !body.result.length) throw unavailable();
  return body.result.length >= 1000 ? null : body.result;
}

// v1 omits the block hash. Check the receipt log before associating it with a canonical header.
async function canonicalRows(rpc: HistoryRpc, matches: ReturnType<typeof decodeRow>[], runner: Address) {
  const blocks = new Map<string, ReturnType<HistoryRpc["getBlock"]>>();
  const receipts = new Map<Hash, ReturnType<HistoryRpc["getTransactionReceipt"]>>();
  return Promise.all(matches.map(async ({ row, data, topics }) => {
    if (!blocks.has(row.blockNumber)) blocks.set(row.blockNumber, rpc.getBlock({ blockNumber: BigInt(row.blockNumber) }));
    if (!receipts.has(row.transactionHash)) receipts.set(row.transactionHash, rpc.getTransactionReceipt({ hash: row.transactionHash }));
    const [header, receipt] = await Promise.all([blocks.get(row.blockNumber)!, receipts.get(row.transactionHash)!]);
    const log = receipt.logs.find(l => String(l.logIndex) === row.logIndex);
    if (!hash(header.hash) || String(header.number) !== row.blockNumber || String(header.timestamp) !== row.timestamp ||
        receipt.status !== "success" || receipt.transactionHash !== row.transactionHash || receipt.blockNumber !== header.number ||
        receipt.blockHash !== header.hash || !log || log.removed || !isAddressEqual(log.address, runner) || log.data !== data ||
        log.topics.length !== topics.length || !log.topics.every((t, i) => t === topics[i])) throw unavailable();
    return { ...row, blockHash: header.hash };
  }));
}

export async function explorerRuns(caller: Address, before: bigint | undefined, runner: Address, rpc: HistoryRpc,
  fetcher: HistoryFetcher = fetch): Promise<RunsPage> {
  const [chainId, head] = await Promise.all([rpc.getChainId(), rpc.getBlockNumber()]);
  if (chainId !== 1301 || head < historyStartBlock) throw unavailable();
  const cursorBlock = before === undefined ? head : before >> 32n;
  const through = cursorBlock > head ? head : cursorBlock < historyStartBlock ? historyStartBlock : cursorBlock;
  const url = new URL("/api", explorer.base);
  url.search = new URLSearchParams({ module: "logs", action: "getLogs", address: runner,
    topic0: signature, topic1: pad(caller.toLowerCase() as Address), topic0_1_opr: "and" }).toString();
  const matches = new Map<bigint, ReturnType<typeof decodeRow>>();
  const ranges: [bigint, bigint][] = [[historyStartBlock, through]];
  const budget = AbortSignal.timeout(15_000);
  let coveredFrom = through;
  for (let requests = 0; ranges.length && matches.size <= historyPageSize; requests++) {
    if (requests >= 24) throw unavailable();
    const [from, to] = ranges.pop()!;
    url.searchParams.set("fromBlock", String(from)); url.searchParams.set("toBlock", String(to));
    const logs = await rangeLogs(url, fetcher, budget);
    if (logs === null) {
      if (from === to) throw unavailable(); // v1 ignores page/offset even within one block.
      const mid = (from + to) / 2n;
      ranges.push([from, mid], [mid + 1n, to]);
      continue;
    }
    coveredFrom = from;
    for (const log of logs) {
      const match = decodeRow(log, runner, caller, from, to);
      const p = BigInt(match.row.position);
      if (before !== undefined && p >= before) continue;
      const existing = matches.get(p);
      if (existing && (existing.row.id !== match.row.id || existing.row.batchId !== match.row.batchId ||
          existing.data !== match.data || existing.row.timestamp !== match.row.timestamp)) throw unavailable();
      matches.set(p, match);
    }
  }
  const positions = [...matches.keys()].sort((a,b) => a > b ? -1 : a < b ? 1 : 0).slice(0, historyPageSize + 1);
  const canonical = await canonicalRows(rpc, positions.map(p => matches.get(p)!), runner);
  const rows = canonical.slice(0, historyPageSize);
  return { rows, nextCursor: canonical.length > historyPageSize ? rows[historyPageSize - 1].position : null,
    index: { source: "blockscout", state: "ready", deployment: null, indexedBlock: null,
      coveredFrom: String(coveredFrom), coveredThrough: String(through) } };
}
