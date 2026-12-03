import { describe, expect, test } from "bun:test";
import {
  type Abi,
  type AbiEvent,
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  type Hash,
  keccak256,
  type PublicClient,
  toHex,
} from "viem";
import manifest from "../../deployments/31337/seeded-pair.json";
import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "../src/abi";
import { validateDeploymentManifest } from "../src/deployment";
import { readFlow, readFlowState } from "../src/flow";

const parsed = validateDeploymentManifest(manifest);
if (!parsed.ok) throw Error("Invalid fixture manifest");
const d = parsed.value;
const vault = d.vaults[0].vault, peer = d.vaults[1].vault;
const flowId = keccak256(toHex("flow")), otherFlow = keccak256(toHex("other"));
const hashOf = (n: bigint, fork = "") => keccak256(toHex(fork + "block" + n));

type RawLog = {
  address: Address;
  topics: [Hash, ...Hash[]];
  data: Hash;
  blockNumber: bigint;
  blockHash: Hash;
  transactionHash: Hash;
  logIndex: number;
  removed: boolean;
};
function log(
  abi: Abi,
  address: Address,
  eventName: string,
  args: Record<string, unknown>,
  blockNumber: bigint,
  logIndex: number,
  tx = "t" + blockNumber,
): RawLog {
  const item = abi.find((e) => e.type === "event" && e.name === eventName) as AbiEvent;
  const body = item.inputs.filter((p) => !p.indexed);
  return {
    address,
    topics: encodeEventTopics({
      abi: [item],
      eventName,
      args: Object.fromEntries(item.inputs.filter((p) => p.indexed).map((p) => [p.name!, args[p.name!]])),
    } as Parameters<typeof encodeEventTopics>[0]) as RawLog["topics"],
    data: encodeAbiParameters(body, body.map((p) => args[p.name!])),
    blockNumber,
    blockHash: hashOf(blockNumber),
    transactionHash: keccak256(toHex(tx)),
    logIndex,
    removed: false,
  };
}
const opened = (n: bigint, id = flowId) =>
  log(strategyVaultAbi, vault, "FlowOpened", {
    flowId: id,
    sellToken0: true,
    amount: 10n,
    limitPriceWad: 2n * 10n ** 18n,
    deadline: 99n,
  }, n, 1);
const filled = (n: bigint, sold: bigint, bought: bigint, who = vault, i = 0) =>
  log(vennorHookAbi, d.hook, "OrderFilled", { vault: who, sold, bought }, n, i);
const closed = (n: bigint, sold: bigint, bought: bigint, i = 2, tx?: string) =>
  log(strategyVaultAbi, vault, "FlowClosed", { flowId, sold, bought, lossQuote: 1n }, n, i, tx);

/** Serves logs by block range, with every block's hash from `hashOf` unless `fork` overrides it. */
function chain(logs: RawLog[], fork: Record<string, Hash> = {}) {
  const ranges: [bigint, bigint][] = [], blocks: bigint[] = [];
  const client = {
    getLogs: async ({ address, fromBlock, toBlock }: { address: Address[]; fromBlock: bigint; toBlock: bigint }) => {
      expect(address).toEqual([d.hook, vault, d.clearinghouse]);
      ranges.push([fromBlock, toBlock]);
      return logs.filter((l) =>
        l.blockNumber >= fromBlock && l.blockNumber <= toBlock &&
        address.some((a) => a.toLowerCase() === l.address.toLowerCase())
      );
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      blocks.push(blockNumber);
      return { number: blockNumber, hash: fork[String(blockNumber)] ?? hashOf(blockNumber) };
    },
  };
  return { client: client as unknown as PublicClient, ranges, blocks };
}
const head = (n: bigint) => ({ number: n, hash: hashOf(n) });

describe("readFlow", () => {
  test("1. pages eth_getLogs at 1,000 blocks over a 2,500 block range", async () => {
    const { client, ranges } = chain([opened(10n), filled(1500n, 4n, 9n), closed(2400n, 4n, 9n)]);
    const w = await readFlow(client, d, vault, flowId, 0n, head(2499n));
    expect(ranges).toEqual([[0n, 999n], [1000n, 1999n], [2000n, 2499n]]);
    expect(w.fills.map((f) => f.blockNumber)).toEqual([1500n]);
    expect([w.filledSell, w.filledBuy, w.externalClaimsIn]).toEqual([4n, 9n, 0n]);
    expect(w.ended).toMatchObject({ kind: "closed", sold: 4n, bought: 9n, lossQuote: 1n, blockNumber: 2400n });
    expect(w.cursor).toEqual(head(2499n));
  });

  test("2. a fill whose block hash is no longer canonical is rejected, as is a moved head", async () => {
    const logs = [opened(10n), filled(20n, 4n, 9n)];
    await expect(readFlow(chain(logs, { "20": hashOf(20n, "fork") }).client, d, vault, flowId, 0n, head(30n)))
      .rejects.toThrow("flow-reorg");
    await expect(readFlow(chain(logs, { "30": hashOf(30n, "fork") }).client, d, vault, flowId, 0n, head(30n)))
      .rejects.toThrow("flow-reorg");
    const removed = [opened(10n), { ...filled(20n, 4n, 9n), removed: true }];
    await expect(readFlow(chain(removed).client, d, vault, flowId, 0n, head(30n))).rejects.toThrow();
  });

  test("3. fills before FlowOpened, after FlowClosed and for the peer vault are not the flow's", async () => {
    const { client } = chain([
      filled(5n, 1n, 2n),
      opened(10n),
      filled(10n, 3n, 6n, vault, 2),
      filled(11n, 7n, 7n, peer),
      filled(12n, 1n, 2n),
      closed(13n, 4n, 8n),
      filled(14n, 1n, 2n),
    ]);
    const w = await readFlow(client, d, vault, flowId, 0n, head(20n));
    expect(w.fills.map((f) => [f.blockNumber, f.logIndex])).toEqual([[10n, 2], [12n, 0]]);
    expect([w.filledSell, w.filledBuy]).toEqual([4n, 8n]);
    const open = await readFlow(chain([opened(10n), filled(12n, 1n, 2n)]).client, d, vault, flowId, 0n, head(20n));
    expect(open.ended).toBeUndefined();
    await expect(readFlow(chain([opened(10n, otherFlow)]).client, d, vault, flowId, 0n, head(20n)))
      .rejects.toThrow("flow-not-opened");
  });

  test("4. FlowClosed.sold different from the summed fills is an error, and so is bought below them", async () => {
    await expect(readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 5n, 8n)]).client, d, vault, flowId,
      0n, head(20n))).rejects.toThrow("flow-sold-mismatch");
    await expect(readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 3n, 8n)]).client, d, vault, flowId,
      0n, head(20n))).rejects.toThrow("flow-sold-mismatch");
    await expect(readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 4n, 7n)]).client, d, vault, flowId,
      0n, head(20n))).rejects.toThrow("flow-bought-mismatch");
  });

  test("5. buy-side claims sent in are externalClaimsIn; an exit or a settlement ends the window", async () => {
    const donated = await readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 4n, 11n)]).client, d, vault,
      flowId, 0n, head(20n));
    expect([donated.filledBuy, donated.ended?.bought, donated.externalClaimsIn]).toEqual([8n, 11n, 3n]);
    const exit = log(strategyVaultAbi, vault, "Redeemed", {
      account: peer,
      receiver: peer,
      shares: 1n,
      amount0: 1n,
      amount1: 1n,
    }, 13n, 3, "exit");
    const exited = await readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 4n, 8n, 2, "exit"), exit])
      .client, d, vault, flowId, 0n, head(20n));
    expect(exited.ended).toMatchObject({ kind: "closed", sold: 4n, bought: 8n });
    const credit = log(pairClearinghouseAbi, d.clearinghouse, "FlowSettled", {
      batchId: otherFlow,
      vault,
      flowSell: 4n,
      flowBuy: 8n,
    }, 13n, 3, "settle");
    const settled = await readFlow(chain([opened(10n), filled(12n, 4n, 8n), closed(13n, 4n, 8n, 2, "settle"), credit])
      .client, d, vault, flowId, 0n, head(20n));
    expect(settled.ended).toMatchObject({ kind: "settled", sold: 4n, bought: 8n });
  });

  test("6. resumes after a canonical cursor and rescans from the start after a non-canonical one", async () => {
    const logs = [opened(10n), filled(12n, 4n, 8n), filled(25n, 1n, 2n)];
    const first = await readFlow(chain(logs).client, d, vault, flowId, 5n, head(20n));
    expect(first.fills.length).toBe(1);
    const next = chain(logs);
    const resumed = await readFlow(next.client, d, vault, flowId, first, head(30n));
    expect(next.ranges).toEqual([[21n, 30n]]);
    expect([resumed.filledSell, resumed.fills.length, resumed.from]).toEqual([5n, 2, 5n]);
    const reorged = chain(logs, { "20": hashOf(20n, "fork") });
    const rescanned = await readFlow(reorged.client, d, vault, flowId, first, head(30n));
    expect(reorged.ranges).toEqual([[5n, 30n]]);
    expect([rescanned.filledSell, rescanned.cursor]).toEqual([5n, head(30n)]);
  });
});

describe("readFlowState", () => {
  test("every read is pinned to one block hash with requireCanonical", async () => {
    const pin = { blockHash: hashOf(7n) }, seen: { functionName: string; blockHash: Hash; requireCanonical: boolean }[] = [];
    const sellId = BigInt(d.currencies[0]);
    const client = {
      readContract: async (r: {
        address: Address;
        functionName: string;
        args?: readonly unknown[];
        blockHash: Hash;
        requireCanonical: boolean;
      }) => {
        seen.push(r);
        switch (r.functionName) {
          case "mark":
            return [12, 1000, 7, true];
          case "vaults":
            return r.args?.[0] === 0n ? peer : vault;
          case "orders":
            return r.args?.[0] === 1n ? [true, true, 99n, 2n * 10n ** 18n] : [false, false, 0n, 0n];
          case "flow":
            return [true, true, 99n, 10n, 2n * 10n ** 18n, flowId];
          case "sessionFlow":
            return ["0x" + "00".repeat(32), 0n, 0n];
          case "managementPaused":
            return false;
          case "balanceOf":
            return r.args?.[1] === sellId ? 6n : 9n;
          case "allowance":
            expect(r.args?.[1]).toBe(d.hook);
            return r.args?.[2] === sellId ? 6n : 0n;
        }
        throw Error(r.functionName);
      },
    } as unknown as PublicClient;
    const state = await readFlowState(client, d, vault, pin);
    expect(seen.length).toBeGreaterThan(8);
    for (const r of seen) expect([r.blockHash, r.requireCanonical]).toEqual([pin.blockHash, true]);
    expect(state).toMatchObject({
      index: 1,
      mark: { tick: 12, observedAt: 1000, tradingOpen: true },
      order: { active: true, sellToken0: true },
      flow: { open: true, id: flowId, sellStart: 10n },
      claims: [6n, 9n],
      hookAllowance: [6n, 0n],
      sold: 4n,
    });
  });

  function stateClient(over: { paused: boolean; allowance: bigint; sellClaims: bigint }) {
    const sellId = BigInt(d.currencies[0]);
    return {
      readContract: async (r: { functionName: string; args?: readonly unknown[] }) => {
        switch (r.functionName) {
          case "mark": return [12, 1000, 7, true];
          case "vaults": return r.args?.[0] === 0n ? peer : vault;
          case "orders": return [false, false, 0n, 0n];
          case "flow": return [true, true, 99n, 10n, 2n * 10n ** 18n, flowId];
          case "sessionFlow": return ["0x" + "00".repeat(32), 0n, 0n];
          case "managementPaused": return over.paused;
          case "balanceOf": return r.args?.[1] === sellId ? over.sellClaims : 9n;
          case "allowance": return r.args?.[2] === sellId ? over.allowance : 0n;
        }
        throw Error(r.functionName);
      },
    } as unknown as PublicClient;
  }

  test("a full fill that leaves sell-token dust in the vault reads as sold out, not paused", async () => {
    const state = await readFlowState(stateClient({ paused: false, allowance: 0n, sellClaims: 1n }), d, vault, { blockHash: hashOf(7n) });
    expect(state.managementPaused).toBe(false);
    expect(state.sold).toBe(10n);
  });

  test("a pause that withdrew the allowance leaves the amount sold unreadable", async () => {
    const state = await readFlowState(stateClient({ paused: true, allowance: 0n, sellClaims: 6n }), d, vault, { blockHash: hashOf(7n) });
    expect(state.sold).toBeNull();
    const fresh = await readFlowState(stateClient({ paused: true, allowance: 4n, sellClaims: 6n }), d, vault, { blockHash: hashOf(7n) });
    expect(fresh.sold).toBe(6n);
  });
});
