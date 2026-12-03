import { type Address, decodeEventLog, type Hash, parseAbi, type PublicClient } from "viem";
import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";

const pageBlocks = 1000n;
const managerAbi = parseAbi([
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function allowance(address owner, address spender, uint256 id) view returns (uint256)",
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type LogRef = { blockNumber: bigint; blockHash: Hash; transactionHash: Hash; logIndex: number };
export interface FlowFill extends LogRef {
  sold: bigint;
  bought: bigint;
}
export interface FlowWindow {
  flowId: Hash;
  vault: Address;
  /** First block of the scan that found `opened`; a non-canonical cursor rescans from here. */
  from: bigint;
  opened: LogRef & { sellToken0: boolean; amount: bigint; limitPriceWad: bigint; deadline: bigint };
  /** The vault's `FlowClosed`: "settled" when the clearinghouse's `FlowSettled` for the vault follows it. */
  ended?: LogRef & { kind: "closed" | "settled"; sold: bigint; bought: bigint; lossQuote: bigint };
  fills: FlowFill[];
  filledSell: bigint;
  filledBuy: bigint;
  /** `ended.bought − filledBuy`: buy-token claims others sent to the vault while the flow was open. */
  externalClaimsIn: bigint;
  cursor: { number: bigint; hash: Hash };
}
type Context = Pick<VerifiedDeployment, "hook" | "clearinghouse" | "vaults">;
type Decoded = LogRef & { source: "hook" | "vault" | "clearinghouse"; name: string; args: Record<string, unknown> };

async function canonical(client: PublicClient, number: bigint, hash: Hash) {
  return (await client.getBlock({ blockNumber: number })).hash === hash;
}

/** Raw logs of the hook, the vault and the clearinghouse, paged at 1,000 blocks and decoded by emitter. */
async function scan(client: PublicClient, d: Context, vault: Address, from: bigint, to: bigint) {
  const address = [d.hook, vault, d.clearinghouse];
  const out: Decoded[] = [];
  for (let start = from; start <= to; start += pageBlocks) {
    const end = start + pageBlocks - 1n < to ? start + pageBlocks - 1n : to;
    for (const log of await client.getLogs({ address, fromBlock: start, toBlock: end })) {
      if (log.removed || log.blockHash === null || log.transactionHash === null || log.logIndex === null) {
        throw Error("flow-log-not-mined");
      }
      const source = same(log.address, d.hook) ? "hook" : same(log.address, vault) ? "vault" : "clearinghouse";
      const abi = source === "hook" ? vennorHookAbi : source === "vault" ? strategyVaultAbi : pairClearinghouseAbi;
      let event;
      try {
        event = decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true });
      } catch {
        throw Error("flow-log-undecodable");
      }
      out.push({
        source,
        name: event.eventName,
        args: (event.args ?? {}) as Record<string, unknown>,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
      });
    }
  }
  return out.sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1
  );
}

/**
 * Fills of one flow over a block range. A fill belongs to the flow by position: same vault, after the
 * vault's `FlowOpened(flowId)` and up to its `FlowClosed`. `to` must come from a hash-checked header.
 * Pass the previous window as `from` to continue from its cursor; when the cursor's block is no longer
 * canonical the whole window is read again from its first block.
 */
export async function readFlow(
  client: PublicClient,
  d: Context,
  vault: Address,
  flowId: Hash,
  from: bigint | FlowWindow,
  to: { number: bigint; hash: Hash },
): Promise<FlowWindow> {
  if (!d.vaults.some((v) => same(v.vault, vault))) throw Error("flow-unknown-vault");
  let previous = typeof from === "bigint" ? undefined : from;
  if (previous && (previous.flowId !== flowId || !same(previous.vault, vault))) throw Error("flow-window-mismatch");
  if (previous && !await canonical(client, previous.cursor.number, previous.cursor.hash)) previous = undefined;
  if (previous && (previous.ended || to.number <= previous.cursor.number)) return previous;
  const start = previous ? previous.cursor.number + 1n : typeof from === "bigint" ? from : from.from;
  const logs = await scan(client, d, vault, start, to.number);

  let opened = previous?.opened, ended: FlowWindow["ended"];
  const fills = [...(previous?.fills ?? [])];
  for (const e of logs) {
    const ref = { blockNumber: e.blockNumber, blockHash: e.blockHash, transactionHash: e.transactionHash, logIndex: e.logIndex };
    if (!opened) {
      if (e.source === "vault" && e.name === "FlowOpened" && e.args.flowId === flowId) {
        const a = e.args as { sellToken0: boolean; amount: bigint; limitPriceWad: bigint; deadline: bigint };
        opened = { ...ref, sellToken0: a.sellToken0, amount: a.amount, limitPriceWad: a.limitPriceWad, deadline: a.deadline };
      }
      continue;
    }
    if (ended) {
      if (
        e.source === "clearinghouse" && e.name === "FlowSettled" && same(String(e.args.vault), vault) &&
        e.transactionHash === ended.transactionHash
      ) {
        if (e.args.flowSell !== ended.sold || e.args.flowBuy !== ended.bought) throw Error("flow-settled-mismatch");
        ended.kind = "settled";
      }
      continue;
    }
    if (e.source === "hook" && e.name === "OrderFilled" && same(String(e.args.vault), vault)) {
      fills.push({ ...ref, sold: e.args.sold as bigint, bought: e.args.bought as bigint });
    } else if (e.source === "vault" && e.name === "FlowClosed") {
      if (e.args.flowId !== flowId) throw Error("flow-window-inconsistent");
      const a = e.args as { sold: bigint; bought: bigint; lossQuote: bigint };
      ended = { ...ref, kind: "closed", sold: a.sold, bought: a.bought, lossQuote: a.lossQuote };
    } else if (e.source === "vault" && e.name === "FlowOpened") throw Error("flow-window-inconsistent");
  }
  if (!opened) throw Error("flow-not-opened");

  const checked = new Map<bigint, Hash>([[to.number, to.hash]]);
  for (const ref of [...fills.slice(previous?.fills.length ?? 0), ...(previous ? [] : [opened]), ...(ended ? [ended] : [])]) {
    if (checked.has(ref.blockNumber) && checked.get(ref.blockNumber) !== ref.blockHash) throw Error("flow-reorg");
    checked.set(ref.blockNumber, ref.blockHash);
  }
  for (const [number, hash] of checked) {
    if (!await canonical(client, number, hash)) throw Error("flow-reorg");
  }

  const filledSell = fills.reduce((s, f) => s + f.sold, 0n), filledBuy = fills.reduce((s, f) => s + f.bought, 0n);
  // The vault measures sold from the hook's allowance, so it equals the fills exactly. Bought is a claim
  // balance difference: any surplus is claims others sent in. The seeded atom is in neither.
  if (ended && ended.sold !== filledSell) throw Error("flow-sold-mismatch");
  if (ended && ended.bought < filledBuy) throw Error("flow-bought-mismatch");
  return {
    flowId,
    vault,
    from: previous ? previous.from : start,
    opened,
    ...(ended ? { ended } : {}),
    fills,
    filledSell,
    filledBuy,
    externalClaimsIn: ended ? ended.bought - filledBuy : 0n,
    cursor: { number: to.number, hash: to.hash },
  };
}

export interface FlowState {
  blockHash: Hash;
  vault: Address;
  /** The vault's slot in the hook's registry. */
  index: 0 | 1;
  mark: { tick: number; observedAt: number; blockNumber: number; tradingOpen: boolean };
  order: { active: boolean; sellToken0: boolean; deadline: bigint; limitPriceWad: bigint };
  flow: { open: boolean; sellToken0: boolean; deadline: bigint; sellStart: bigint; priceWad: bigint; id: Hash };
  /** Set only inside a settlement transaction; zero between transactions. */
  sessionFlow: { flowId: Hash; sold: bigint; bought: bigint };
  managementPaused: boolean;
  /** The vault's ERC-6909 claims of currency0 and currency1. */
  claims: [bigint, bigint];
  /** The vault's ERC-6909 allowance to the hook for currency0 and currency1. */
  hookAllowance: [bigint, bigint];
  /**
   * `sellStart − min(allowance, sell claims)`, as the vault measures it, for an open flow. Null when no
   * flow is open, or while management is paused with a zero allowance and sell claims left: the pause
   * withdrew the allowance into a private escrow, so the amount sold is not readable at this block.
   * Unpaused, a zero allowance means the hook sold it all; sell claims left over are dust. A pause never
   * re-approves on resume, so a flow paused and resumed also reads as sold out: it can fill nothing more.
   */
  sold: bigint | null;
}

/** Hook order, vault flow and claim balances, every read pinned to one canonical block hash. */
export async function readFlowState(
  client: PublicClient,
  d: Pick<VerifiedDeployment, "hook" | "manager" | "currencies" | "vaults">,
  vault: Address,
  pin: { blockHash: Hash },
): Promise<FlowState> {
  if (!d.vaults.some((v) => same(v.vault, vault))) throw Error("flow-unknown-vault");
  const at = { blockHash: pin.blockHash, requireCanonical: true } as const;
  const hook = { address: d.hook, abi: vennorHookAbi, ...at } as const;
  const own = { address: vault, abi: strategyVaultAbi, ...at } as const;
  const manager = { address: d.manager, abi: managerAbi, ...at } as const;
  const ids = d.currencies.map((c) => BigInt(c)) as [bigint, bigint];
  const [mark, v0, v1, o0, o1, flow, session, paused, c0, c1, a0, a1] = await Promise.all([
    client.readContract({ ...hook, functionName: "mark" }),
    client.readContract({ ...hook, functionName: "vaults", args: [0n] }),
    client.readContract({ ...hook, functionName: "vaults", args: [1n] }),
    client.readContract({ ...hook, functionName: "orders", args: [0n] }),
    client.readContract({ ...hook, functionName: "orders", args: [1n] }),
    client.readContract({ ...own, functionName: "flow" }),
    client.readContract({ ...own, functionName: "sessionFlow" }),
    client.readContract({ ...own, functionName: "managementPaused" }),
    client.readContract({ ...manager, functionName: "balanceOf", args: [vault, ids[0]] }),
    client.readContract({ ...manager, functionName: "balanceOf", args: [vault, ids[1]] }),
    client.readContract({ ...manager, functionName: "allowance", args: [vault, d.hook, ids[0]] }),
    client.readContract({ ...manager, functionName: "allowance", args: [vault, d.hook, ids[1]] }),
  ]);
  const index = same(v0, vault) ? 0 : same(v1, vault) ? 1 : undefined;
  if (index === undefined) throw Error("flow-vault-not-registered");
  const order = index === 0 ? o0 : o1;
  const [open, sellToken0, deadline, sellStart, priceWad, id] = flow;
  const claims: [bigint, bigint] = [c0, c1], hookAllowance: [bigint, bigint] = [a0, a1];
  const side = sellToken0 ? 0 : 1;
  const unsold = hookAllowance[side] < claims[side] ? hookAllowance[side] : claims[side];
  return {
    blockHash: pin.blockHash,
    vault,
    index,
    mark: { tick: mark[0], observedAt: mark[1], blockNumber: mark[2], tradingOpen: mark[3] },
    order: { active: order[0], sellToken0: order[1], deadline: order[2], limitPriceWad: order[3] },
    flow: { open, sellToken0, deadline, sellStart, priceWad, id },
    sessionFlow: { flowId: session[0], sold: session[1], bought: session[2] },
    managementPaused: paused,
    claims,
    hookAllowance,
    sold: open && (!paused || hookAllowance[side] > 0n || claims[side] === 0n) ? sellStart - unsold : null,
  };
}
