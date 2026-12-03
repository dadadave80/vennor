// Server-only public reads. The browser cannot select the RPC, the contracts or the calls.
import {
  type Address, createPublicClient, decodeFunctionData, encodeAbiParameters, erc20Abi, fallback, formatUnits, type Hex, hexToBigInt, http,
  isAddress, isAddressEqual, isHex, keccak256, parseAbi, parseAbiParameters, type PublicClient, toHex,
} from "viem";
import {
  isKeeperRecipe, pairClearinghouseAbi, readFlowState, strategyVaultAbi, vennorHookAbi, type VerifiedDeployment, verifyDeployment,
} from "@vennor/sdk";
import { explorer } from "./chain";
import { cohortDeployment, type WorkspaceDeployment, workspaceDeployment } from "./deployment";
import { rpcPageBlocks, rpcWindowBlocks } from "./pair-activity";
import type { PairKey } from "./workspace-roles";

/** healthy is undefined when it cannot be judged: neither the explorer nor the recent RPC window shows a keeper transaction. */
/** checked: the explorer answered, or the RPC window holds a keeper transaction; a missing lastActionAt then means it has sent nothing. */
export type KeeperStatus = { address: Address; ethWei: string; lastActionAt?: number; lastAction?: string; healthy?: boolean; checked?: boolean };

/** The keeper's alert threshold (keeper task step 5). */
export const keeperMinWei = 5_000_000_000_000_000n;
/**
 * The keeper runs as a GitHub Action every 5 minutes. Awards and request posts are HTTP, so its only regular
 * transaction is re-posting the 1-hour flow. GitHub runs schedules late under load, so allow six missed runs.
 */
const keeperRunSeconds = 5 * 60;
export const keeperQuietSeconds = 60 * 60 + 6 * keeperRunSeconds;

/** The keeper's latest sent transaction, null when it has sent none. Throws when the explorer does not answer. */
async function latestKeeperTx(keeper: Address, fetcher: typeof fetch, contracts?: KeeperContracts) {
  const response = await fetcher(`${explorer.base}/api/v2/addresses/${keeper}/transactions?filter=from`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw Error("Explorer unavailable.");
  const body = await response.json() as { items?: { timestamp?: string; method?: string | null; from?: { hash?: string }; to?: { hash?: string } | null; raw_input?: string }[] };
  if (!Array.isArray(body.items)) throw Error("Explorer unavailable.");
  const sent = body.items.find((tx) => tx.from?.hash?.toLowerCase() === keeper.toLowerCase());
  if (!sent) return null;
  const at = Date.parse(sent.timestamp ?? "");
  if (!Number.isFinite(at)) throw Error("Explorer unavailable.");
  const to = sent.to?.hash && isAddress(sent.to.hash) ? sent.to.hash : null;
  const decoded = keeperAction({ to, input: isHex(sent.raw_input) ? sent.raw_input : "0x" }, keeper, contracts);
  return { at: Math.floor(at / 1000), method: decoded ?? sent.method ?? undefined };
}

/** The clearinghouse and vaults a keeper transaction can address. */
export type KeeperContracts = { clearinghouse: Address; vaults: readonly Address[] };

const managerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
/** PoolManager storage slot of the pool's packed slot0 (Pools mapping at slot 6). */
function poolStateSlot(d: Pick<VerifiedDeployment, "currencies" | "fee" | "tickSpacing" | "hook">) {
  const id = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"),
    [d.currencies[0], d.currencies[1], d.fee, d.tickSpacing, d.hook]));
  return keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]));
}
/** The signed 24-bit tick packed above the 160-bit sqrt price in slot0. */
export function slot0Tick(word: Hex) {
  const raw = Number((hexToBigInt(word) >> 160n) & 0xffffffn);
  return raw >= 0x800000 ? raw - 0x1000000 : raw;
}

/**
 * What a transaction from the keeper's address did: its heartbeat (a self-send), the keeper's own hourly flow, a
 * curator order posted from the same address, or a flow close. Undefined for anything else.
 */
export function keeperAction(tx: { to: string | null; input: Hex }, keeper: Address, contracts?: KeeperContracts) {
  if (tx.to && isAddressEqual(tx.to as Address, keeper)) return "heartbeat";
  if (!tx.to || !contracts || tx.input.length < 10) return undefined;
  try {
    if (isAddressEqual(tx.to as Address, contracts.clearinghouse)) {
      const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
      if (call.functionName === "openFlow") {
        return isKeeperRecipe(call.args[0]) ? "openFlow" : "curatorOrder";
      }
    } else if (contracts.vaults.some((v) => isAddressEqual(v, tx.to as Address))) {
      if (decodeFunctionData({ abi: strategyVaultAbi, data: tx.input }).functionName === "closeFlow") return "closeFlow";
    }
  } catch { /* Calldata this app does not know. */ }
  return undefined;
}

type KeeperRpc = Pick<PublicClient, "getBlock" | "getTransactionCount">;

/**
 * The keeper's newest transaction of any kind in the same recent block window the activity fallback reads: the
 * block where its nonce last rose, found by bisecting the window. Null when the window holds none.
 */
export async function rpcKeeperTx(client: KeeperRpc, keeper: Address, contracts?: KeeperContracts) {
  const latest = await client.getBlock();
  const head = latest.number;
  const first = head >= rpcWindowBlocks ? head - rpcWindowBlocks + 1n : 0n;
  const sent = (blockNumber: bigint) => client.getTransactionCount({ address: keeper, blockNumber });
  const nonce = await sent(head);
  if (nonce === 0 || (first > 0n && await sent(first - 1n) === nonce)) return null;
  let low = first, high = head;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (await sent(mid) === nonce) high = mid;
    else low = mid + 1n;
  }
  const block = await client.getBlock({ blockNumber: low, includeTransactions: true });
  const tx = block.transactions.filter((t) => isAddressEqual(t.from, keeper)).at(-1);
  // A fork's clock can drift from the wall clock, so the age is measured on chain.
  return {
    at: Number(block.timestamp),
    age: Number(latest.timestamp - block.timestamp),
    method: tx ? keeperAction({ to: tx.to, input: tx.input }, keeper, contracts) : undefined,
  };
}

/**
 * Low ETH is unhealthy on its own. Otherwise health comes from the explorer, or, when it cannot answer (or there is
 * none, as on a local fork), from the keeper's flow transactions in the recent RPC window. When neither shows one,
 * healthy is left undefined, so the UI never reports a false outage.
 */
export async function readKeeper(
  client: Pick<PublicClient, "getBalance">,
  keeper: Address,
  now: number,
  explorerReads: boolean,
  fetcher: typeof fetch = fetch,
  recent?: () => Promise<{ at: number; method?: string } | null>,
  contracts?: KeeperContracts,
): Promise<KeeperStatus> {
  const [wei, last] = await Promise.all([
    client.getBalance({ address: keeper }),
    (async () => {
      const seen = explorerReads ? await latestKeeperTx(keeper, fetcher, contracts).catch(() => undefined) : undefined;
      if (seen !== undefined || !recent) return seen;
      return (await recent().catch(() => null)) ?? undefined;
    })(),
  ]);
  const status: KeeperStatus = { address: keeper, ethWei: String(wei), lastActionAt: last?.at, lastAction: last?.method, checked: last !== undefined };
  if (wei < keeperMinWei) return { ...status, healthy: false };
  if (last === undefined) return status;
  return { ...status, healthy: last !== null && now - last.at <= keeperQuietSeconds };
}

export function readRpcUrl(chainId: number, configured = process.env.VENNOR_READ_RPC_URL) {
  if (configured) return configured;
  if (chainId === 1301) return "https://sepolia.unichain.org";
  if (chainId === 31337) return "http://127.0.0.1:8545";
  throw Error("Configure a read RPC for this deployment.");
}

export async function readPair(client: PublicClient, config: WorkspaceDeployment) {
  const verified = await verifyDeployment(client, config.manifest);
  if (!verified.ok) throw Error("Could not verify the configured deployment.");
  return readVerifiedPair(client, verified.value, config.environment, config.publicNetwork);
}

export async function readVerifiedPair(
  client: PublicClient,
  d: VerifiedDeployment,
  environment: string,
  publicNetwork: boolean,
) {
  const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
  const [block, mark, reference, slot0, symbols, vaults] = await Promise.all([
    client.getBlock({ blockHash: pin.blockHash }),
    client.readContract({ ...pin, address: d.hook, abi: vennorHookAbi, functionName: "mark" }),
    client.readContract({ ...pin, address: d.hook, abi: vennorHookAbi, functionName: "read" }),
    client.readContract({ ...pin, address: d.manager, abi: managerAbi, functionName: "extsload", args: [poolStateSlot(d)] }),
    Promise.all(
      d.currencies.map((address) =>
        client.readContract({ ...pin, address, abi: erc20Abi, functionName: "symbol" })
      ),
    ),
    Promise.all(d.vaults.map(async (v) => {
      const at = { ...pin, address: v.vault, abi: strategyVaultAbi } as const;
      const [phase, assets, supply, consentUntil, openable, paused, flow, position] = await Promise.all([
        client.readContract({ ...at, functionName: "phase" }),
        client.readContract({ ...at, functionName: "totalAssets" }),
        client.readContract({ ...at, functionName: "totalSupply" }),
        client.readContract({ ...at, functionName: "openConsentUntil" }),
        client.readContract({ ...at, functionName: "openable" }),
        client.readContract({ ...at, functionName: "managementPaused" }),
        client.readContract({ ...at, functionName: "flow" }),
        client.readContract({ ...at, functionName: "position" }),
      ]);
      const label = (["Setup", "Active", "Closed"] as const)[phase];
      if (!label) throw Error("Unrecognized vault phase.");
      // What public swaps left of an open order, so a sold-out order is not shown as resting. Null while a pause holds its escrow.
      const sold = flow[0] ? (await readFlowState(client, d, v.vault, { blockHash: pin.blockHash })).sold : null;
      return {
        address: v.vault,
        curator: v.curator,
        phase: label,
        depositClose: v.policy.depositClose,
        expiry: v.policy.expiry,
        assets: assets.map((amount, i) => formatUnits(amount, d.decimals[i]!)),
        supply: formatUnits(supply, 18),
        consentUntil,
        openable,
        paused,
        flowOpen: flow[0],
        flowDeadline: String(flow[2]),
        flowSellToken0: flow[1],
        flowId: flow[5],
        flowRemaining: flow[0] && sold !== null ? String(flow[3] - sold) : null,
        maxSpotDeviation: Number(v.policy.maxSpotDeviation),
        positionLower: position.lower,
        positionUpper: position.upper,
      };
    })),
  ]);
  const canonical = await client.getBlock({ blockNumber: d.blockNumber });
  if (canonical.hash !== pin.blockHash || block.number !== d.blockNumber) throw Error("Snapshot changed.");
  const now = block.timestamp;
  return {
    chainId: d.chainId,
    environment,
    publicNetwork,
    hook: d.hook,
    tradingOpen: mark[3],
    blockNumber: String(d.blockNumber),
    blockHash: pin.blockHash,
    timestamp: Number(now),
    symbols,
    /** The hook's reference (read()) and the pool's spot tick at this block, as the keeper's drift check reads them. */
    market: { referencePriceWad: String(reference[0]), referenceTick: Number(reference[1]), spotTick: slot0Tick(slot0) } as
      { referencePriceWad: string; referenceTick: number; spotTick: number } | undefined,
    vaults: vaults.map((v) => ({
      ...v,
      depositsOpen: v.phase === "Setup" && v.supply !== "0" && now < BigInt(v.depositClose),
      consentLive: v.consentUntil > 0 && BigInt(v.consentUntil) >= now,
      expired: now > BigInt(v.expiry),
    })),
  };
}
/** stale: the read failed and this is the last good snapshot. */
export type PairSnapshot = Awaited<ReturnType<typeof readPair>> & { pair: PairKey; keeper?: KeeperStatus; stale?: true };

/**
 * The public pair falls back to the public sequencer when the configured RPC fails. Any other deployment (a local
 * fork may also use chain 1301) reads only its configured RPC, so a fork never silently reads the real chain.
 */
export function readClient(config: WorkspaceDeployment) {
  const options = { batch: { batchSize: 16 }, timeout: 9000, retryCount: 1, retryDelay: 350 };
  const primary = readRpcUrl(config.manifest.chainId);
  const fallbackUrl = config.publicNetwork ? readRpcUrl(config.manifest.chainId, "") : primary;
  return createPublicClient({
    cacheTime: 0,
    transport: fallbackUrl === primary
      ? http(primary, options)
      : fallback([http(primary, options), http(fallbackUrl, options)]),
  });
}

async function readConfigured(config: WorkspaceDeployment) {
  const client = readClient(config);
  const { keeper } = config.manifest;
  const contracts = { clearinghouse: config.manifest.clearinghouse, vaults: config.manifest.vaults.map((v) => v.vault) };
  const snapshot = await readPair(client, config);
  if (!keeper) return snapshot;
  // Chain time throughout, the clock the lapse check uses: a fork's clock can run ahead of the wall clock.
  const keeperStatus = await readKeeper(client, keeper, snapshot.timestamp, config.publicNetwork, fetch, async () => {
    const seen = await rpcKeeperTx(client, keeper, contracts);
    return seen && { at: seen.at, method: seen.method };
  }, contracts);
  return { ...snapshot, keeper: keeperStatus };
}

/** Resolves null when the cohort pair is not configured. */
export async function publicPairSnapshot(
  key: PairKey = "trading",
  read: (config: WorkspaceDeployment) => Promise<Omit<PairSnapshot, "pair">> = readConfigured,
): Promise<PairSnapshot | null> {
  const config = key === "cohort" ? await cohortDeployment() : await workspaceDeployment();
  return config ? { ...await read(config), pair: key } : null;
}

const snapshotTtlMs = 12_000;
type CacheEntry = { at: number; value?: PairSnapshot | null; inflight?: Promise<PairSnapshot | null> };

/**
 * Serves each pair from a 12 s module cache, joins a read already in flight, and on a failed read serves the last
 * good snapshot marked stale. bust skips the TTL but still joins an in-flight read.
 */
export function createSnapshotCache(
  read: (key: PairKey) => Promise<PairSnapshot | null> = publicPairSnapshot,
  now: () => number = Date.now,
) {
  const entries = new Map<PairKey, CacheEntry>();
  return async function cachedSnapshot(key: PairKey, bust = false): Promise<PairSnapshot | null> {
    let entry = entries.get(key);
    if (!entry) entries.set(key, entry = { at: 0 });
    if (!bust && entry.value !== undefined && now() - entry.at < snapshotTtlMs) return entry.value;
    const e = entry;
    e.inflight ??= read(key).then(
      (value) => {
        e.value = value;
        e.at = now();
        return value;
      },
    ).finally(() => {
      e.inflight = undefined;
    });
    try {
      return await e.inflight;
    } catch (error) {
      if (e.value) return { ...e.value, stale: true };
      throw error;
    }
  };
}

export const cachedPairSnapshot = createSnapshotCache();
