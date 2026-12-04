import { expect, test } from "bun:test";
import { type Address, encodeAbiParameters, encodeEventTopics, getAbiItem, type Hex, pad, toHex } from "viem";
import { strategyVaultAbi, vennorHookAbi } from "@vennor/sdk";
import { type ActivityContracts, describeActivity, describeGroup, groupActivity, pairActivity, rpcPageBlocks } from "../lib/pair-activity";

const contracts: ActivityContracts = {
  hook: "0x9e929181cBbEc28CACb3718B2196F552Da392Ac8",
  clearinghouse: "0xdc5B2eE33D278Ce5E6Fe796601ce818702f83c66",
  vaults: ["0x25823B18694194dBf99a8de3783224d5471Fc844", "0xDc3FDf9E0c10Ca23619D5CFa49F88aF58e8A3A1F"],
};
const filled = getAbiItem({ abi: vennorHookAbi, name: "OrderFilled" });
const subscribed = getAbiItem({ abi: strategyVaultAbi, name: "Subscribed" });
const tx = (n: number) => pad(toHex(n), { size: 32 });

function fillLog(n: number, vault: Address = contracts.vaults[0]) {
  return {
    topics: encodeEventTopics({ abi: [filled], eventName: "OrderFilled", args: { vault } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [10n ** 18n, 2n * 10n ** 18n]),
    transaction_hash: tx(n),
    index: 0,
    block_number: 1_000 + n,
    block_timestamp: "2026-12-01T16:39:26.000000Z",
  };
}
function subscribeLog(n: number) {
  const account = contracts.vaults[1];
  return {
    topics: encodeEventTopics({ abi: [subscribed], eventName: "Subscribed", args: { account, receiver: account } }),
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
      [10n ** 18n, 5n * 10n ** 18n, 5n * 10n ** 18n],
    ),
    transaction_hash: tx(n),
    index: 3,
    block_number: 1_000 + n,
    block_timestamp: "2026-12-01T16:39:26.000000Z",
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const noClient = {
  getBlockNumber: () => Promise.reject(Error("must not use the RPC")),
  getLogs: () => Promise.reject(Error("must not use the RPC")),
};

test("explorer pages are followed and deduped by transaction hash and log index", async () => {
  const urls: string[] = [];
  const fetcher = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes(contracts.hook) && !url.includes("?")) {
      return json({ items: [fillLog(2), fillLog(1)], next_page_params: { block_number: 1001, index: 0 } });
    }
    // The second page repeats the last row of the first.
    if (url.includes(contracts.hook)) return json({ items: [fillLog(1), fillLog(0)], next_page_params: null });
    if (url.includes(contracts.vaults[0])) return json({ items: [subscribeLog(5)], next_page_params: null });
    // A foreign event (decoded or not) and an OrderFilled emitted by the wrong contract are dropped.
    if (url.includes(contracts.clearinghouse)) return json({ items: [fillLog(9)], next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
  const activity = await pairActivity(contracts, noClient, true, fetcher);
  expect(activity.source).toBe("blockscout");
  expect(activity.coveredFrom).toBeNull();
  expect(activity.rows.map((r) => [r.event, r.blockNumber])).toEqual([
    ["Subscribed", 1005],
    ["OrderFilled", 1002],
    ["OrderFilled", 1001],
    ["OrderFilled", 1000],
  ]);
  expect(activity.rows[0]!.vault).toBe(contracts.vaults[0]);
  expect(urls.find((u) => u.includes("block_number=1001&index=0"))).toBeDefined();
});

test("explorer history beyond five pages reports the span every address covers", async () => {
  let hookPages = 0;
  const fetcher = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes(contracts.hook)) {
      hookPages++;
      return json({ items: [fillLog(100 - hookPages)], next_page_params: { block_number: 1, index: hookPages } });
    }
    if (url.includes(contracts.vaults[0])) return json({ items: [subscribeLog(1)], next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
  const activity = await pairActivity(contracts, noClient, true, fetcher);
  expect(hookPages).toBe(5);
  expect(activity.coveredFrom).toBe(1095);
  // The vault row predates the hook's covered span, so it is left out rather than shown with a gap.
  expect(activity.rows.every((r) => r.blockNumber >= 1095)).toBe(true);
});

test("an explorer 5xx falls back to RPC logs in pages of at most 1,000 blocks", async () => {
  const windows: [bigint, bigint][] = [];
  let open = 0;
  let peak = 0;
  const client = {
    getBlockNumber: async () => 20_000n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      windows.push([fromBlock, toBlock]);
      peak = Math.max(peak, ++open);
      await new Promise((r) => setTimeout(r, 1));
      open--;
      if (fromBlock !== 19_001n) return [];
      const log = fillLog(7);
      return [{
        address: contracts.hook,
        topics: log.topics,
        data: log.data as Hex,
        transactionHash: log.transaction_hash,
        logIndex: 0,
        blockNumber: 19_500n,
      }];
    },
  };
  const fetcher = (async () => json({ message: "bad gateway" }, 502)) as unknown as typeof fetch;
  const activity = await pairActivity(contracts, client as never, true, fetcher);
  expect(activity.source).toBe("rpc");
  expect(activity.coveredFrom).toBe(15_001);
  expect(activity.coveredThrough).toBe(20_000);
  expect(windows.length).toBe(5);
  for (const [from, to] of windows) expect(to - from + 1n <= rpcPageBlocks).toBe(true);
  expect(windows[0]![0]).toBe(15_001n);
  expect(windows.at(-1)![1]).toBe(20_000n);
  expect(peak).toBeLessThanOrEqual(2);
  expect(activity.rows.map((r) => [r.event, r.blockNumber])).toEqual([["OrderFilled", 19_500]]);
});

test("a private deployment never calls the explorer", async () => {
  const fetcher = (async () => {
    throw Error("must not call the explorer");
  }) as unknown as typeof fetch;
  const client = { getBlockNumber: async () => 10n, getLogs: async () => [] };
  const activity = await pairActivity(contracts, client as never, false, fetcher);
  expect(activity).toEqual({ rows: [], source: "rpc", coveredFrom: 0, coveredThrough: 10 });
});

test("rows read in plain language with token symbols, and fills name no token", () => {
  const tokens = { decimals: [18, 18] as const, symbols: ["VDB", "VDA"] };
  const base = { txHash: tx(1), logIndex: 0, blockNumber: 1, vault: contracts.vaults[0] };
  expect(describeActivity({ ...base, event: "Subscribed", args: { amount0: "5000000000000000000", amount1: "2500000000000000000" } }, tokens))
    .toEqual({ title: "Liquidity provider subscribed", detail: "5 VDB + 2.5 VDA" });
  expect(describeActivity({ ...base, event: "FlowOpened", args: { sellToken0: false, amount: "1000000000000000000" } }, tokens).detail)
    .toBe("Sells 1 VDA");
  expect(describeActivity({ ...base, event: "OrderFilled", args: { sold: "1", bought: "2" } }, tokens).detail).toBeUndefined();
  // Both sides of each change carry the same number of decimals.
  expect(describeActivity({ ...base, event: "VaultSettled", args: {
    before0: "9997000500000000000000", after0: "9897030495000000000000", before1: "10005079501000000000000", after1: "10104879501000000000000",
  } }, tokens).detail).toBe("VDB 9,997.000500 → 9,897.030495 · VDA 10,005.079501 → 10,104.879501");
});

test("one settlement transaction reads as one row naming the solver, both amounts and the closed order", () => {
  const tokens = { decimals: [18, 18] as const, symbols: ["VDB", "VDA"] };
  const solver = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
  const base = { txHash: tx(7), blockNumber: 9, timestamp: 100, vault: contracts.vaults[0] };
  const groups = groupActivity([
    { ...base, logIndex: 9, event: "FlowClosed", args: {} },
    { ...base, logIndex: 8, event: "VaultSettled", args: {
      residualSell: "2000000000000000000", residualBuy: "2001000000000000000",
      before0: "10000000000000000000", after0: "8000000000000000000", before1: "10000000000000000000", after1: "12001000000000000000",
    } },
    { ...base, logIndex: 7, event: "SingleSettled", args: { solver } },
    { txHash: tx(6), blockNumber: 8, logIndex: 1, event: "Subscribed", vault: contracts.vaults[0], args: { amount0: "1000000000000000000", amount1: "1000000000000000000" } },
  ]);
  expect(groups.map((g) => g.rows.length)).toEqual([3, 1]);
  expect(describeGroup(groups[0]!, tokens)).toEqual({
    title: "Solver settled 2 VDB for 2.001 VDA · order closed",
    detail: "VDB 10 → 8 · VDA 10.000 → 12.001",
    solver,
  });
  expect(describeGroup(groups[1]!, tokens)).toEqual({ title: "Liquidity provider subscribed", detail: "1 VDB + 1 VDA" });
  // A crossing settles both vaults in one transaction: each vault keeps its own row and balances.
  const settle = (vault: typeof base.vault, logIndex: number, before0: string, after0: string) => ({ ...base, vault, logIndex, event: "VaultSettled" as const, args: {
    before0, after0, before1: "10000000000000000000", after1: "10000000000000000000",
  } });
  const paired = groupActivity([settle(contracts.vaults[0], 1, "10000000000000000000", "9000000000000000000"), settle(contracts.vaults[1], 2, "10000000000000000000", "11000000000000000000")]);
  expect(paired.map((g) => [g.vault, describeGroup(g, tokens).detail])).toEqual([
    [contracts.vaults[0], "VDB 10 → 9 · VDA 10 → 10"],
    [contracts.vaults[1], "VDB 10 → 11 · VDA 10 → 10"],
  ]);
});
