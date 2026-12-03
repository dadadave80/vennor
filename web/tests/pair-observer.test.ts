import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex, PublicClient } from "viem";
import { validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/1301/flow-workspace.json";
import record from "../../deployments/1301/flow-pair.json";
import {
  createSnapshotCache,
  keeperMinWei,
  keeperQuietSeconds,
  type PairSnapshot,
  publicPairSnapshot,
  readKeeper,
  rpcKeeperTx,
  readRpcUrl,
  readVerifiedPair,
} from "../lib/pair-observer";

const parsed = validateDeploymentManifest(manifest);
if (!parsed.ok) throw Error("Invalid fixture");
const deployment: VerifiedDeployment = {
  ...parsed.value,
  blockNumber: BigInt(record.snapshot.blockNumber),
  verifiedBlockHash: parsed.value.blockHash,
  domain: {
    name: "VennorClearinghouse",
    version: "1",
    chainId: 1301n,
    verifyingContract: parsed.value.clearinghouse,
  },
};
function provider(canonical: boolean) {
  return {
    async getBlock(args: { blockNumber?: bigint; blockHash?: string }) {
      return {
        hash: args.blockNumber && !canonical ? "0x1234" : deployment.blockHash,
        number: deployment.blockNumber,
        timestamp: BigInt(deployment.vaults[0].policy.depositClose),
      };
    },
    async readContract(
      args: { address: string; functionName: string; blockHash?: string; requireCanonical?: boolean },
    ) {
      expect(args.blockHash).toBe(deployment.blockHash);
      expect(args.requireCanonical).toBe(true);
      const values: Record<string, unknown> = {
        mark: [0, 0, 0, false],
        read: [10n ** 18n, 0, 0n],
        // slot0: tick -3 packed above the 160-bit sqrt price.
        extsload: "0x" + ((2n ** 24n - 3n) << 160n).toString(16).padStart(64, "0"),
        symbol: args.address === deployment.currencies[0] ? "VDB" : "VDA",
        phase: 0,
        totalAssets: [100n * 10n ** 18n, 100n * 10n ** 18n],
        totalSupply: 10n ** 18n,
        openConsentUntil: 0,
        openable: false,
        managementPaused: false,
        flow: [false, false, 0n, 0n, 0n, "0x" + "00".repeat(32)],
        position: { lower: -1200, upper: 1200, liquidity: 0n },
      };
      if (!(args.functionName in values)) throw Error("Unexpected call");
      return values[args.functionName];
    },
  } as unknown as PublicClient;
}
test("the default manifest ties the workspace and canonical manager to public deployment evidence", () => {
  expect(manifest.blockHash).toBe(record.snapshot.blockHash);
  expect(manifest.chainId).toBe(1301);
  for (const c of record.contracts) {
    expect(String(deployment.runtimeCodeHashes[c.address])).toBe(c.runtimeHash);
  }
  expect(deployment.vaults.map((v) => String(v.vault))).toEqual(record.snapshot.vaults.map((v) => v.address));
  expect(readRpcUrl(1301, "")).toBe("https://sepolia.unichain.org");
  expect(readRpcUrl(31337, "")).toBe("http://127.0.0.1:8545");
  expect(() => readRpcUrl(1, "")).toThrow();
});
test("both balances, chain, symbols and cutoff use the same canonical observation", async () => {
  const snap = await readVerifiedPair(provider(true), deployment, manifest.environment, false);
  expect(snap.symbols).toEqual(["VDB", "VDA"]);
  for (const vault of snap.vaults) {
    expect(vault.phase).toBe("Setup");
    expect(vault.assets).toEqual(["100", "100"]);
    expect(vault.depositsOpen).toBe(false);
    expect(vault.consentLive).toBe(false);
  }
  expect(snap.tradingOpen).toBe(false);
  expect(snap.publicNetwork).toBe(false);
  expect(snap.market).toEqual({ referencePriceWad: String(10n ** 18n), referenceTick: 0, spotTick: -3 });
  expect(snap.vaults[0].flowDeadline).toBe("0");
  expect([snap.vaults[0].positionLower, snap.vaults[0].positionUpper]).toEqual([-1200, 1200]);
  expect(JSON.parse(JSON.stringify(snap)).blockHash).toBe(record.snapshot.blockHash);
});
test("the observer refuses a head reorganized during the read", async () => {
  await expect(readVerifiedPair(provider(false), deployment, manifest.environment, false)).rejects.toThrow(
    "Snapshot changed",
  );
});

const previousCohort = process.env.VENNOR_COHORT_DEPLOYMENT;
let cohortDir = "";
afterEach(async () => {
  if (previousCohort === undefined) delete process.env.VENNOR_COHORT_DEPLOYMENT;
  else process.env.VENNOR_COHORT_DEPLOYMENT = previousCohort;
  if (cohortDir) await rm(cohortDir, { recursive: true, force: true });
  cohortDir = "";
});
test("the cohort snapshot reads the cohort configuration and is tagged with its key", async () => {
  cohortDir = await mkdtemp(join(tmpdir(), "vennor-web-cohort-"));
  const path = join(cohortDir, "cohort.json");
  await writeFile(path, JSON.stringify({ ...manifest, environment: "Open cohort" }));
  process.env.VENNOR_COHORT_DEPLOYMENT = path;
  const environments: string[] = [];
  const read = async (config: { environment: string }) => {
    environments.push(config.environment);
    return { environment: config.environment } as PairSnapshot;
  };
  const cohort = await publicPairSnapshot("cohort", read);
  expect(cohort).toMatchObject({ pair: "cohort", environment: "Open cohort" });
  const trading = await publicPairSnapshot("trading", read);
  expect(trading).toMatchObject({ pair: "trading", environment: manifest.environment });
  expect(environments).toEqual(["Open cohort", manifest.environment]);
});
test("a missing cohort resolves null so the route can answer 404", async () => {
  delete process.env.VENNOR_COHORT_DEPLOYMENT;
  expect(await publicPairSnapshot("cohort", () => Promise.reject(Error("must not read")))).toBeNull();
});

test("the snapshot cache serves within 12 s, joins reads in flight and never caches a failure", async () => {
  let clock = 0;
  let reads = 0;
  let fail = false;
  const cache = createSnapshotCache(async (key) => {
    reads++;
    await new Promise((r) => setTimeout(r, 1));
    if (fail) throw Error("rpc down");
    return { pair: key, blockNumber: String(reads) } as PairSnapshot;
  }, () => clock);
  const [a, b] = await Promise.all([cache("trading"), cache("trading", true)]);
  expect(reads).toBe(1);
  expect(a).toBe(b);
  clock = 11_000;
  expect((await cache("trading"))!.blockNumber).toBe("1");
  expect(reads).toBe(1);
  expect((await cache("trading", true))!.blockNumber).toBe("2");
  await cache("cohort");
  expect(reads).toBe(3);

  // A dead RPC after a good read serves the last block, marked stale, and keeps retrying.
  fail = true;
  clock = 30_000;
  expect(await cache("trading")).toMatchObject({ blockNumber: "2", stale: true });
  expect(await cache("trading")).toMatchObject({ blockNumber: "2", stale: true });
  expect(reads).toBe(5);
  fail = false;
  const fresh = await cache("trading");
  expect(fresh!.blockNumber).toBe("6");
  expect(fresh!.stale).toBeUndefined();
});

test("a failed first read has nothing stale to serve and rejects", async () => {
  const cache = createSnapshotCache(() => Promise.reject(Error("rpc down")));
  await expect(cache("trading")).rejects.toThrow("rpc down");
});

describe("keeper health", () => {
  const keeper = "0x939B9B302E04Fc0774330e1704A782ACbE07c037" as const;
  const now = 1_800_000_000;
  const funded = { getBalance: async () => keeperMinWei };
  const iso = (unix: number) => new Date(unix * 1000).toISOString();
  const explorer = (items: unknown[]) =>
    (async (url: string | URL) => {
      expect(String(url)).toContain(`/api/v2/addresses/${keeper}/transactions?filter=from`);
      return new Response(JSON.stringify({ items }));
    }) as typeof fetch;
  const sent = (at: number, method = "openFlow") => ({ timestamp: iso(at), method, from: { hash: keeper.toLowerCase() } });

  test("the quiet window covers the hourly flow re-post plus late 5-minute GitHub runs", () => {
    expect(keeperQuietSeconds).toBe(90 * 60);
  });
  test("healthy when funded and its last sent transaction is inside the window; top-ups do not count", async () => {
    const topUp = { timestamp: iso(now - 10), method: null, from: { hash: "0xDAdaDA4E8038641212262Fd94E816d4A57CDC751" } };
    const status = await readKeeper(funded, keeper, now, true, explorer([topUp, sent(now - 61 * 60)]));
    expect(status).toEqual({
      address: keeper,
      ethWei: String(keeperMinWei),
      lastActionAt: now - 61 * 60,
      lastAction: "openFlow",
      healthy: true,
      checked: true,
    });
  });
  test("offline once the last transaction is older than the window, or when it never sent one", async () => {
    expect((await readKeeper(funded, keeper, now, true, explorer([sent(now - keeperQuietSeconds - 1)]))).healthy).toBe(false);
    expect(await readKeeper(funded, keeper, now, true, explorer([]))).toMatchObject({ healthy: false, lastActionAt: undefined });
  });
  test("low ETH is offline even when the explorer is down", async () => {
    const low = { getBalance: async () => keeperMinWei - 1n };
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    expect(await readKeeper(low, keeper, now, true, down)).toMatchObject({ healthy: false });
  });
  test("an explorer failure, or no explorer, leaves health unknown rather than false", async () => {
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const unknown = await readKeeper(funded, keeper, now, true, down);
    expect(unknown).toEqual({ address: keeper, ethWei: String(keeperMinWei), lastActionAt: undefined, lastAction: undefined, checked: false });
    expect("healthy" in unknown).toBe(false);
    const never = (async () => {
      throw Error("must not call the explorer");
    }) as unknown as typeof fetch;
    expect((await readKeeper(funded, keeper, now, false, never)).healthy).toBeUndefined();
  });
  test("without an explorer, the keeper's flow transactions in the RPC window decide health", async () => {
    const never = (async () => {
      throw Error("must not call the explorer");
    }) as unknown as typeof fetch;
    const recent = await readKeeper(funded, keeper, now, false, never, async () => ({ at: now - 300, method: "openFlow" }));
    expect(recent).toMatchObject({ healthy: true, lastActionAt: now - 300, lastAction: "openFlow", checked: true });
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    expect((await readKeeper(funded, keeper, now, true, down, async () => ({ at: now - 300, method: "openFlow" }))).healthy).toBe(true);
    const none = await readKeeper(funded, keeper, now, false, never, async () => null);
    expect(none.healthy).toBeUndefined();
    expect(none.checked).toBe(false);
  });
  test("rpcKeeperTx finds the keeper's newest transaction of any kind and names what it did", async () => {
    const vault = "0x00000000000000000000000000000000000000a1" as const;
    const clearinghouse = "0x00000000000000000000000000000000000000c1" as const;
    const contracts = { clearinghouse, vaults: [vault] };
    // The keeper sent its third transaction, a heartbeat, in block 8,500; another sender used block 8,990.
    const nonceAt = (n: bigint) => n >= 8_500n ? 3 : n >= 4_200n ? 2 : 1;
    const client = {
      getBlock: async ({ blockNumber }: { blockNumber?: bigint } = {}) =>
        blockNumber === undefined ? { number: 9_000n, timestamp: 10_000n } : {
          number: blockNumber, timestamp: 10_000n - (9_000n - blockNumber),
          transactions: blockNumber === 8_500n ? [{ from: keeper, to: keeper, input: "0x" }] : [],
        },
      getTransactionCount: async ({ blockNumber }: { blockNumber: bigint }) => nonceAt(blockNumber),
    };
    expect(await rpcKeeperTx(client as never, keeper, contracts)).toEqual({ at: 9_500, age: 500, method: "heartbeat" });
    const quiet = { ...client, getTransactionCount: async () => 3 };
    expect(await rpcKeeperTx(quiet as never, keeper, contracts)).toBeNull();
  });
  test("a curator order from the keeper's address is told apart from the keeper's own hourly flow", async () => {
    const { keeperAction } = await import("../lib/pair-observer");
    const { encodeFunctionData } = await import("viem");
    const { keeperCentre, keeperTerms, pairClearinghouseAbi } = await import("@vennor/sdk");
    const clearinghouse = "0x00000000000000000000000000000000000000c1" as const;
    // The keeper's band follows the price: here it was signed at a reference of 0.98935.
    const terms = keeperTerms(keeperCentre(989_357_000_000_000_000n), true, 2n * 10n ** 18n);
    const intent = {
      vault: keeper, poolId: ("0x" + "1".repeat(64)) as Hex, policyHash: ("0x" + "2".repeat(64)) as Hex, positionEpoch: 1n, nonce: 1000n,
      validAfter: 1000n, deadline: 4600n, lower: -60, upper: 60, sellToken0: true, sellAmount: 2n * 10n ** 18n, minLiquidity: 1n,
      maxActionCostQuote: 0n, maxExplicitFeeQuote: 0n, ...terms,
    };
    const open = (i: typeof intent) => encodeFunctionData({ abi: pairClearinghouseAbi, functionName: "openFlow", args: [i, "0x"] as never });
    const contracts = { clearinghouse, vaults: [] };
    expect(keeperAction({ to: clearinghouse, input: open(intent) }, keeper, contracts)).toBe("openFlow");
    expect(keeperAction({ to: clearinghouse, input: open({ ...intent, deadline: 1600n }) }, keeper, contracts)).toBe("curatorOrder");
    expect(keeperAction({ to: clearinghouse, input: open({ ...intent, minPriceWad: 990000000000000000n, maxPriceWad: 1010000000000000000n }) }, keeper, contracts)).toBe("curatorOrder");
    expect(keeperAction({ to: keeper, input: "0x" }, keeper, contracts)).toBe("heartbeat");
  });
});
