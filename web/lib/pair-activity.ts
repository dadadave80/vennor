// Public pair history. Reads the explorer's indexed logs, or recent RPC logs when the explorer is unavailable.
import { type Address, decodeEventLog, getAbiItem, type Hex, isAddressEqual, type PublicClient } from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "@vennor/sdk";
import { explorer } from "./chain";
import { formatAmount } from "./format";
import { tokenLabel } from "./labels";

const hookEvents = ["OrderFilled", "TradingOpened"] as const;
const clearinghouseEvents = ["VaultSettled", "SingleSettled"] as const;
const vaultEvents = ["Subscribed", "Redeemed", "FlowOpened", "FlowClosed", "Activated", "OpenApproved", "ManagementPauseChanged"] as const;
const abi = [
  ...hookEvents.map((name) => getAbiItem({ abi: vennorHookAbi, name })),
  ...clearinghouseEvents.map((name) => getAbiItem({ abi: pairClearinghouseAbi, name })),
  ...vaultEvents.map((name) => getAbiItem({ abi: strategyVaultAbi, name })),
];
type EventName = (typeof hookEvents)[number] | (typeof clearinghouseEvents)[number] | (typeof vaultEvents)[number];

export type ActivityRow = {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  /** Unix seconds, when the source reports it. */
  timestamp?: number;
  event: EventName;
  /** Absent for pair-wide events such as TradingOpened. */
  vault?: Address;
  /** Decoded event arguments, bigints as decimal strings. */
  args: Record<string, string | boolean>;
};
export type PairActivity = {
  rows: ActivityRow[];
  source: "blockscout" | "rpc";
  /** First block the rows cover; null when the explorer returned the full history. */
  coveredFrom: number | null;
  /** RPC scans pin every page to this head. The explorer does not supply an index cursor. */
  coveredThrough?: number;
};
export type ActivityContracts = { hook: Address; clearinghouse: Address; vaults: readonly Address[] };
type RawLog = { address: string; topics: readonly (Hex | null)[]; data: Hex; txHash: Hex; logIndex: number; blockNumber: number; timestamp?: number };

export const explorerPages = 5;
export const rpcWindowBlocks = 5_000n;
export const rpcPageBlocks = 1_000n;

function emitter(event: EventName, contracts: ActivityContracts) {
  if ((hookEvents as readonly string[]).includes(event)) return [contracts.hook];
  if ((clearinghouseEvents as readonly string[]).includes(event)) return [contracts.clearinghouse];
  return contracts.vaults;
}

/** Keeps only the pair's events, emitted by the contract that defines them and about one of its vaults. */
function toRow(log: RawLog, contracts: ActivityContracts): ActivityRow | null {
  const topics = log.topics.filter((t): t is Hex => t !== null);
  if (!topics.length) return null;
  let decoded;
  try {
    decoded = decodeEventLog({ abi, topics: topics as [Hex, ...Hex[]], data: log.data, strict: true });
  } catch {
    return null;
  }
  const event = decoded.eventName as EventName;
  if (!emitter(event, contracts).some((a) => isAddressEqual(a, log.address as Address))) return null;
  const args: Record<string, string | boolean> = {};
  for (const [k, v] of Object.entries((decoded.args ?? {}) as Record<string, unknown>)) {
    args[k] = typeof v === "boolean" ? v : String(v);
  }
  const vault = (vaultEvents as readonly string[]).includes(event) ? log.address as Address : args.vault as Address | undefined;
  if (vault !== undefined && !contracts.vaults.some((v) => isAddressEqual(v, vault))) return null;
  return {
    txHash: log.txHash,
    logIndex: log.logIndex,
    blockNumber: log.blockNumber,
    timestamp: log.timestamp,
    event,
    vault: vault && contracts.vaults.find((v) => isAddressEqual(v, vault)),
    args,
  };
}

function collect(logs: RawLog[], contracts: ActivityContracts, from: number | null) {
  const rows = new Map<string, ActivityRow>();
  for (const log of logs) {
    const row = toRow(log, contracts);
    if (row && (from === null || row.blockNumber >= from)) rows.set(row.txHash.toLowerCase() + ":" + row.logIndex, row);
  }
  return [...rows.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
}

type ExplorerLog = { topics?: (Hex | null)[]; data?: Hex; transaction_hash?: Hex; index?: number; block_number?: number; block_timestamp?: string };

/** Up to explorerPages pages per address; the oldest block reached when the history did not fit. */
async function explorerLogs(address: Address, fetcher: typeof fetch) {
  const logs: RawLog[] = [];
  let params: Record<string, string> | null = {};
  for (let page = 0; page < explorerPages && params; page++) {
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    const response = await fetcher(`${explorer.base}/api/v2/addresses/${address}/logs${query && "?" + query}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error("Explorer unavailable.");
    const body = await response.json() as { items?: ExplorerLog[]; next_page_params?: Record<string, string> | null };
    if (!Array.isArray(body.items)) throw Error("Explorer unavailable.");
    for (const item of body.items) {
      if (!item.transaction_hash || !Array.isArray(item.topics) || typeof item.data !== "string") throw Error("Explorer unavailable.");
      const at = Date.parse(item.block_timestamp ?? "");
      logs.push({
        address,
        topics: item.topics,
        data: item.data,
        txHash: item.transaction_hash,
        logIndex: Number(item.index),
        blockNumber: Number(item.block_number),
        timestamp: Number.isFinite(at) ? Math.floor(at / 1000) : undefined,
      });
    }
    params = body.next_page_params ?? null;
  }
  const oldest = params && logs.length ? Math.min(...logs.map((l) => l.blockNumber)) : null;
  return { logs, oldest };
}

export async function explorerActivity(contracts: ActivityContracts, fetcher: typeof fetch = fetch): Promise<PairActivity> {
  const reads = await Promise.all(
    [contracts.hook, contracts.clearinghouse, ...contracts.vaults].map((a) => explorerLogs(a, fetcher)),
  );
  // When any address's history was cut short, report only the span every address covers.
  const bounds = reads.flatMap((r) => r.oldest === null ? [] : [r.oldest]);
  const coveredFrom = bounds.length ? Math.max(...bounds) : null;
  return { rows: collect(reads.flatMap((r) => r.logs), contracts, coveredFrom), source: "blockscout", coveredFrom };
}

export async function rpcActivity(
  contracts: ActivityContracts,
  client: Pick<PublicClient, "getBlockNumber" | "getLogs">,
): Promise<PairActivity> {
  const head = await client.getBlockNumber();
  const first = head >= rpcWindowBlocks ? head - rpcWindowBlocks + 1n : 0n;
  const windows: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (let from = first; from <= head; from += rpcPageBlocks) {
    windows.push({ fromBlock: from, toBlock: from + rpcPageBlocks - 1n < head ? from + rpcPageBlocks - 1n : head });
  }
  const address = [contracts.hook, contracts.clearinghouse, ...contracts.vaults];
  const logs: RawLog[] = [];
  for (let i = 0; i < windows.length; i += 2) {
    const pages = await Promise.all(windows.slice(i, i + 2).map((w) => client.getLogs({ address, ...w })));
    for (const log of pages.flat()) {
      if (log.transactionHash === null || log.logIndex === null || log.blockNumber === null) continue;
      const stamp = (log as { blockTimestamp?: bigint | null }).blockTimestamp;
      logs.push({
        address: log.address,
        topics: log.topics,
        data: log.data,
        txHash: log.transactionHash,
        logIndex: log.logIndex,
        blockNumber: Number(log.blockNumber),
        timestamp: typeof stamp === "bigint" ? Number(stamp) : undefined,
      });
    }
  }
  return { rows: collect(logs, contracts, null), source: "rpc", coveredFrom: Number(first), coveredThrough: Number(head) };
}

/** The explorer is used only for the public network; any explorer failure falls back to recent RPC logs. */
export async function pairActivity(
  contracts: ActivityContracts,
  client: Pick<PublicClient, "getBlockNumber" | "getLogs">,
  publicNetwork: boolean,
  fetcher: typeof fetch = fetch,
): Promise<PairActivity> {
  if (publicNetwork) {
    try {
      return await explorerActivity(contracts, fetcher);
    } catch {
      // Fall through to the RPC window.
    }
  }
  return rpcActivity(contracts, client);
}

type Tokens = { decimals: readonly [number, number]; symbols: readonly (string | undefined)[] };
const amount = (atoms: string | boolean | undefined, i: 0 | 1, t: Tokens) =>
  `${formatAmount(BigInt(String(atoms ?? 0)), t.decimals[i])} ${tokenLabel(t.symbols, i)}`;

/** A plain-language line for one row. OrderFilled carries no direction, so it names no token. */
/** before → after, both sides at the same number of decimals. */
function change(before: unknown, after: unknown, decimals: number) {
  const [from, to] = [before, after].map((v) => formatAmount(BigInt(String(v)), decimals));
  const places = Math.max(...[from!, to!].map((s) => s.startsWith("<") ? 0 : (s.split(".")[1] ?? "").length));
  const pad = (s: string) => {
    if (s.startsWith("<")) return s;
    const [whole, fraction = ""] = s.split(".");
    return places ? whole + "." + fraction.padEnd(places, "0") : s;
  };
  return pad(from!) + " → " + pad(to!);
}

/** Every event one transaction emitted for one vault (a paired settlement is two rows), newest first, in log order. */
export type ActivityGroup = { txHash: Hex; blockNumber: number; timestamp?: number; vault?: Address; rows: ActivityRow[] };

export function groupActivity(rows: readonly ActivityRow[]): ActivityGroup[] {
  const groups = new Map<string, ActivityGroup>();
  for (const row of rows) {
    const key = row.txHash.toLowerCase() + ":" + (row.vault ?? "").toLowerCase();
    let group = groups.get(key);
    if (!group) groups.set(key, group = { txHash: row.txHash, blockNumber: row.blockNumber, timestamp: row.timestamp, vault: row.vault, rows: [] });
    group.rows.push(row);
    group.timestamp ??= row.timestamp;
    group.vault ??= row.vault;
  }
  for (const group of groups.values()) group.rows.sort((a, b) => a.logIndex - b.logIndex);
  return [...groups.values()];
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const clause = (row: ActivityRow, tokens: Tokens) => row.event === "FlowClosed" ? "order closed" : lower(describeActivity(row, tokens).title);

/**
 * One line for one transaction. A solver settlement names both amounts (the solver is returned for its address chip),
 * with the vault's balances before and after as its detail; other events in the same transaction follow as clauses.
 */
export function describeGroup(group: ActivityGroup, tokens: Tokens): { title: string; detail?: string; solver?: Address } {
  const settled = group.rows.find((r) => r.event === "VaultSettled"), single = group.rows.find((r) => r.event === "SingleSettled");
  if (settled) {
    const a = settled.args;
    // The vault sold whichever token its balance lost.
    const sold: 0 | 1 = BigInt(String(a.after0)) < BigInt(String(a.before0)) ? 0 : 1;
    const bought: 0 | 1 = sold === 0 ? 1 : 0;
    const head = !single ? "Rebalance settled"
      : BigInt(String(a.residualSell ?? 0)) > 0n
      ? "Solver settled " + amount(a.residualSell, sold, tokens) + " for " + amount(a.residualBuy, bought, tokens)
      : "Solver settled the order";
    const rest = group.rows.filter((r) => r !== settled && r !== single).map((r) => clause(r, tokens));
    return {
      title: [head, ...rest].join(" · "),
      detail: describeActivity(settled, tokens).detail,
      ...(single && typeof single.args.solver === "string" && { solver: single.args.solver as Address }),
    };
  }
  const [first, ...others] = group.rows;
  const lead = describeActivity(first!, tokens);
  return {
    title: [lead.title, ...others.map((r) => clause(r, tokens))].join(" · "),
    detail: [lead.detail, ...others.map((r) => describeActivity(r, tokens).detail)].filter(Boolean).join(" · ") || undefined,
  };
}

export function describeActivity(row: ActivityRow, tokens: Tokens): { title: string; detail?: string } {
  const a = row.args;
  switch (row.event) {
    case "OrderFilled":
      return { title: "A public swap filled the vault's resting order" };
    case "TradingOpened":
      return { title: "Trading opened on the pair" };
    case "VaultSettled":
      return {
        title: "Rebalance settled",
        detail: `${tokenLabel(tokens.symbols, 0)} ${change(a.before0, a.after0, tokens.decimals[0])} · ${tokenLabel(tokens.symbols, 1)} ${change(a.before1, a.after1, tokens.decimals[1])}`,
      };
    case "SingleSettled":
      return { title: "A solver settled the remaining order" };
    case "Subscribed":
      return { title: "Liquidity provider subscribed", detail: `${amount(a.amount0, 0, tokens)} + ${amount(a.amount1, 1, tokens)}` };
    case "Redeemed":
      return { title: "Liquidity provider withdrew in kind", detail: `${amount(a.amount0, 0, tokens)} + ${amount(a.amount1, 1, tokens)}` };
    case "FlowOpened":
      return { title: "Curator posted a rebalance order", detail: "Sells " + amount(a.amount, a.sellToken0 === true ? 0 : 1, tokens) };
    case "FlowClosed":
      return { title: "Rebalance order closed" };
    case "Activated":
      return { title: "Vault activated its liquidity position" };
    case "OpenApproved":
      return { title: "Curator approved opening the vault" };
    case "ManagementPauseChanged":
      return { title: a.paused === true ? "Management paused" : "Management resumed" };
  }
}
