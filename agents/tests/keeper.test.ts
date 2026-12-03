import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Address, Hash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  type ExternalAward,
  type ExternalQuote,
  externalQuoteDigest,
  type ExternalRfq,
  hashFlowIntent,
  type Intent,
  keeperCentre,
  keeperTerms,
} from "@vennor/sdk";
import {
  explorerLastSent,
  httpRelay,
  type KeeperChain,
  keeperExplorerUrl,
  keeperIntent,
  keeperLimits,
  keeperRecipe,
  type KeeperRelay,
  keeperSellsToken0,
  keeperTick,
  outsideSignedBand,
  quoteTermsProblem,
  relayCreateKey,
  restingIntent,
  type TickOptions,
  type VaultView,
} from "../src/keeper";

const WAD = 10n ** 18n;
const keeper = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const domain = {
  name: "VennorClearinghouse", version: "1", chainId: 1301n,
  verifyingContract: "0x00000000000000000000000000000000000000c1",
} as const;
const T0 = 1_800_000_000n;

function baseView(over: Partial<VaultView> = {}): VaultView {
  return {
    now: T0,
    vault: "0x00000000000000000000000000000000000000a1",
    curator: keeper,
    policyHash: ("0x" + "11".repeat(32)) as Hash,
    poolId: ("0x" + "22".repeat(32)) as Hash,
    phase: "Active",
    paused: false,
    tradingOpen: true,
    openedAt: T0 - 7200n,
    epoch: 3n,
    position: { lower: -1200, upper: 1200 },
    lastRebalanceAt: T0 - 7200n,
    policy: { minRebalanceInterval: 60n, maxSpotDeviation: 29, expiry: T0 + 365n * 86400n, maxIdleBps: 5000 },
    spotTick: 0,
    referenceTick: 0,
    referencePriceWad: WAD,
    remainingBudgetQuote: 1000n * WAD,
    assets: [10_000n * WAD, 10_000n * WAD],
    idle: [0n, 0n],
    flow: closedFlow(),
    ...over,
  };
}
function closedFlow(): VaultView["flow"] {
  return { open: false, sellToken0: false, deadline: 0n, sellStart: 0n, priceWad: 0n, id: ("0x" + "00".repeat(32)) as Hash, remaining: null };
}
/** The vault's record of a recipe flow signed at the view's reference; it opened at priceWad (the same price by default). */
function flowOpenedAt(view: VaultView, openedAt: bigint, sold = 0n, sellToken0 = true, priceWad = view.referencePriceWad): VaultView["flow"] {
  return flowOf(keeperIntent(view, openedAt, keeperRecipe.sellAmount, sellToken0), priceWad, sold);
}
function flowOf(intent: Intent, priceWad: bigint, sold = 0n): VaultView["flow"] {
  return {
    open: true, sellToken0: intent.sellToken0, deadline: BigInt(intent.deadline), sellStart: BigInt(intent.sellAmount), priceWad,
    id: hashFlowIntent(intent, domain), remaining: BigInt(intent.sellAmount) - sold,
  };
}

class FakeChain implements KeeperChain {
  account = keeper;
  domain = domain;
  calls: string[] = [];
  wei = WAD / 10n;
  last: number | null | undefined = undefined;
  badSignatures = new Set<string>();
  constructor(public view: VaultView) {}
  async observe() { return structuredClone(this.view); }
  async balance() { return this.wei; }
  async lastSentAt() { return this.last; }
  async openFlow(intent: Intent) {
    if (this.view.flow.open) throw Error("FlowActive");
    if (this.view.now < this.view.lastRebalanceAt + this.view.policy.minRebalanceInterval) throw Error("TooSoon");
    if (this.view.referencePriceWad < BigInt(intent.minPriceWad) || this.view.referencePriceWad > BigInt(intent.maxPriceWad)) {
      throw Error("PriceOutsideIntent");
    }
    this.calls.push("openFlow:" + intent.nonce);
    this.view.flow = flowOf(intent, this.view.referencePriceWad);
    return "0x01" as Hash;
  }
  async closeFlow() {
    this.calls.push("closeFlow");
    this.view.flow = closedFlow();
    return "0x02" as Hash;
  }
  async heartbeat() { this.calls.push("heartbeat"); return "0x03" as Hash; }
  async signRfq(intent: Intent) {
    this.calls.push("signRfq");
    return { schema: "vennor-rfq/1", intent, intentDigest: "0x" + "33".repeat(32) } as unknown as ExternalRfq;
  }
  async quoteSignatureProblem(_rfq: ExternalRfq, quote: ExternalQuote) {
    return this.badSignatures.has(quote.solver) ? "bad signature" : null;
  }
  quoteDigest(quote: ExternalQuote) {
    return externalQuoteDigest(quote, { chainId: 1301, clearinghouse: domain.verifyingContract });
  }
  async signAward(_rfq: ExternalRfq, quote: ExternalQuote) {
    this.calls.push("signAward:" + quote.solver);
    return { schema: "vennor-award/1" } as unknown as ExternalAward;
  }
  async wait(seconds: number) {
    this.calls.push("wait:" + seconds);
    this.view.now += BigInt(seconds);
  }
}

class FakeRelay implements KeeperRelay {
  published: { key: string; nonce: string }[] = [];
  awards: string[] = [];
  quotes: ExternalQuote[] = [];
  awardedTo?: string;
  fail = false;
  async publish(rfq: ExternalRfq, key: string) {
    if (this.fail) throw Error("Relay unavailable");
    this.published.push({ key, nonce: rfq.intent.nonce });
    return "room-" + rfq.intent.nonce;
  }
  async room() { return { quotes: this.quotes, ...(this.awardedTo && { awardedTo: this.awardedTo }) }; }
  async award(id: string) { this.awards.push(id); }
}

function quote(solver: string, view: VaultView, over: Partial<ExternalQuote> = {}): ExternalQuote {
  const remaining = view.flow.remaining!;
  return {
    schema: "vennor-quote/1",
    deploymentBlockHash: ("0x" + "44".repeat(32)) as Hash,
    intentDigest: ("0x" + "33".repeat(32)) as Hash,
    solver: solver as Address,
    remainingSell: String(remaining),
    offeredBuy: String(remaining * 995n / 1000n),
    expiresAt: String(view.now + 1200n),
    signature: "0x",
    ...over,
  };
}

function run(chain: FakeChain, relay: FakeRelay | undefined, over: Partial<TickOptions> = {}) {
  return keeperTick({
    chain, relay, createKey: "ab".repeat(32), firstSeen: {}, clock: () => Number(chain.view.now),
    awardGraceSeconds: 240, maxWaitSeconds: 120, ...over,
  });
}

describe("keeper flow", () => {
  test("opens the recipe flow when none rests, then publishes it publicly", async () => {
    const chain = new FakeChain(baseView()), relay = new FakeRelay();
    const report = await run(chain, relay);
    expect(report.problems).toEqual([]);
    expect(chain.calls).toEqual(["openFlow:" + T0, "signRfq"]);
    expect(chain.view.flow.deadline).toBe(T0 + 3600n);
    expect(relay.published).toEqual([{ key: "ab".repeat(32), nonce: String(T0) }]);
    expect(report.roomId).toBe("room-" + T0);
  });

  test("sells the rich token: token0 above tick 0, token1 at or below it", async () => {
    expect(keeperSellsToken0(baseView({ referenceTick: -5 }))).toBe(false);
    expect(keeperSellsToken0(baseView({ referenceTick: 0 }))).toBe(false);
    expect(keeperSellsToken0(baseView({ referenceTick: 1 }))).toBe(true);
    for (const [tick, sellToken0] of [[-20, false], [0, false], [20, true]] as const) {
      const price = tick > 0 ? 1002n * WAD / 1000n : tick < 0 ? 998n * WAD / 1000n : WAD;
      const chain = new FakeChain(baseView({ referenceTick: tick, spotTick: tick, referencePriceWad: price })), relay = new FakeRelay();
      const report = await run(chain, relay);
      expect(report.problems).toEqual([]);
      expect(chain.view.flow.open).toBe(true);
      expect(chain.view.flow.sellToken0).toBe(sellToken0);
      expect(relay.published.length).toBe(1);
    }
  });

  test("recognises its own token1 flow and keeps it resting after the price crosses back", async () => {
    const view = baseView({ referenceTick: -20, spotTick: -20, referencePriceWad: 998n * WAD / 1000n });
    view.flow = flowOpenedAt(view, T0 - 600n, 0n, false);
    const intent = restingIntent(view, domain)!;
    expect(intent.sellToken0).toBe(false);
    expect(intent.minBuyAmount).toBe(String(keeperTerms(keeperCentre(998n * WAD / 1000n), false, keeperRecipe.sellAmount).minBuyAmount));
    // The side is fixed when the flow opens; a later move across tick 0, inside the signed band, does not close it.
    Object.assign(view, { referenceTick: 10, spotTick: 10, referencePriceWad: 1001n * WAD / 1000n });
    expect(outsideSignedBand(view, intent)).toBe(false);
    expect(restingIntent(view, domain)).toEqual(intent);
    const chain = new FakeChain(view), relay = new FakeRelay();
    chain.last = Number(T0 - 60n);
    const report = await run(chain, relay);
    expect(report.problems).toEqual([]);
    expect(chain.calls).toEqual(["signRfq"]);
  });

  test("an exhausted solver budget is a problem and skips publishing, but the flow still rests", async () => {
    const chain = new FakeChain(baseView({ remainingBudgetQuote: keeperRecipe.maxActionCost - 1n })), relay = new FakeRelay();
    const report = await run(chain, relay);
    expect(report.problems.join(" ")).toContain("Solver budget exhausted");
    expect(chain.calls).toEqual(["openFlow:" + T0]);
    expect(relay.published).toEqual([]);
    chain.view.remainingBudgetQuote = keeperRecipe.maxActionCost;
    chain.view.now += 60n;
    const next = await run(chain, relay);
    expect(next.problems).toEqual([]);
    expect(relay.published.length).toBe(1);
  });

  test("a second run on a healthy flow sends nothing and re-publishes the same request", async () => {
    const chain = new FakeChain(baseView()), relay = new FakeRelay();
    await run(chain, relay);
    chain.calls = [];
    chain.view.now += 300n;
    const report = await run(chain, relay);
    expect(report.actions).toEqual([]);
    expect(chain.calls).toEqual(["signRfq"]);
    expect(relay.published.map((p) => p.nonce)).toEqual([String(T0), String(T0)]);
    expect(new Set(relay.published.map((p) => p.key)).size).toBe(1);
  });

  test("closes a flow about to lapse before opening the next, never opening while one is open", async () => {
    const view = baseView({ now: T0 + 3400n });
    view.flow = flowOpenedAt(view, T0);
    const chain = new FakeChain(view);
    const report = await run(chain, new FakeRelay());
    expect(report.problems).toEqual([]);
    expect(chain.calls).toEqual(["closeFlow", "openFlow:" + (T0 + 3400n), "signRfq"]);
  });

  test("waits out minRebalanceInterval in the same run after a recent settlement", async () => {
    const chain = new FakeChain(baseView({ lastRebalanceAt: T0 - 5n }));
    const report = await run(chain, new FakeRelay());
    expect(report.problems).toEqual([]);
    expect(chain.calls).toEqual(["wait:57", "openFlow:" + (T0 + 57n), "signRfq"]);
  });

  test("defers the open to the next run when minRebalanceInterval is longer than the in-run wait", async () => {
    const view = baseView({ lastRebalanceAt: T0, policy: { ...baseView().policy, minRebalanceInterval: 600n } });
    const chain = new FakeChain(view);
    const report = await run(chain, new FakeRelay());
    expect(chain.calls).toEqual(["heartbeat"]);
    expect(report.problems).toEqual([]);
    expect(report.notes.join(" ")).toContain("The next run opens it");
  });

  test("closes a flow with nothing left to fill and replaces it, without claiming public swaps bought it", async () => {
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n, keeperRecipe.sellAmount);
    const chain = new FakeChain(view);
    const report = await run(chain, new FakeRelay());
    expect(chain.calls).toEqual(["closeFlow", "openFlow:" + T0, "signRfq"]);
    // A pause then resume also reads 0 left, so the reason names both causes.
    expect(report.actions[0]).toContain("public swaps bought it all, or a pause withdrew the rest");
  });

  test("recognises a flow whose reference moved between signing and the open", () => {
    const view = baseView({ referencePriceWad: 1_003_456_000_000_000_000n });
    const signed = keeperIntent(view, T0 - 600n, keeperRecipe.sellAmount, true);
    for (const opened of [view.referencePriceWad + 37n * 10n ** 14n, view.referencePriceWad - 45n * 10n ** 14n]) {
      view.flow = flowOf(signed, opened);
      expect(restingIntent(view, domain)).toEqual(signed);
    }
    view.flow = { ...flowOf(signed, view.referencePriceWad), id: ("0x" + "98".repeat(32)) as Hash };
    expect(restingIntent(view, domain)).toBeNull();
  });

  test("opens at any reference inside the position range, with the band centred on it", async () => {
    // Where the soak's 2,500-token sell left the price: tick -107.
    for (const [tick, price] of [[-107, 989_357_000_000_000_000n], [1100, 1_116_296_000_000_000_000n]] as const) {
      const chain = new FakeChain(baseView({ referenceTick: tick, spotTick: tick, referencePriceWad: price })), relay = new FakeRelay();
      const report = await run(chain, relay);
      expect(report.problems).toEqual([]);
      expect(chain.view.flow.open).toBe(true);
      const intent = restingIntent(chain.view, domain)!;
      expect(BigInt(intent.minPriceWad)).toBeLessThan(price);
      expect(BigInt(intent.maxPriceWad)).toBeGreaterThan(price);
      expect(relay.published.length).toBe(1);
    }
  });

  test("closes a flow whose band the reference left and reopens around the new price in the same run", async () => {
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n);
    Object.assign(view, { referenceTick: -60, spotTick: -60, referencePriceWad: 994_018_000_000_000_000n });
    const chain = new FakeChain(view), relay = new FakeRelay();
    const report = await run(chain, relay);
    expect(report.problems).toEqual([]);
    expect(chain.calls).toEqual(["closeFlow", "openFlow:" + T0, "signRfq"]);
    expect(report.actions[0]).toContain("left its signed band");
    expect(outsideSignedBand(chain.view, restingIntent(chain.view, domain)!)).toBe(false);
  });

  test("holds outside the position range: closes any flow, opens none, alerts", async () => {
    const view = baseView({ referenceTick: 1200, spotTick: 1200, referencePriceWad: 1_127_486_000_000_000_000n });
    view.flow = flowOpenedAt(view, T0 - 600n);
    const chain = new FakeChain(view), relay = new FakeRelay();
    const report = await run(chain, relay);
    expect(chain.calls).toEqual(["closeFlow"]);
    expect(report.problems.join(" ")).toContain("outside the vault's position range -1200 to 1200");
    expect(report.problems.join(" ")).toContain("Price stuck outside the position range");
  });

  test("sells a token whose idle balance passed 2,000 bps of the vault, whatever the price", async () => {
    const view = baseView({ referenceTick: -100, spotTick: -100, referencePriceWad: 990_050_000_000_000_000n });
    view.idle = [4250n * WAD, 0n];
    expect(keeperSellsToken0(view)).toBe(true);
    const chain = new FakeChain(view);
    const report = await run(chain, new FakeRelay());
    expect(report.problems).toEqual([]);
    expect(chain.view.flow.sellToken0).toBe(true);
  });

  test("reports idle inventory near maxIdleBps", async () => {
    const view = baseView();
    view.idle = [5000n * WAD, 4200n * WAD];
    const report = await run(new FakeChain(view), new FakeRelay());
    expect(report.problems.join(" ")).toContain("Idle inventory near maxIdleBps: 4600 bps");
    view.idle = [4000n * WAD, 4000n * WAD];
    expect((await run(new FakeChain(view), new FakeRelay())).problems).toEqual([]);
  });

  test("on price drift it closes the flow, opens none, alerts, and never pauses", async () => {
    const view = baseView({ spotTick: 40, referenceTick: 0 });
    view.flow = flowOpenedAt(view, T0 - 600n);
    const chain = new FakeChain(view), relay = new FakeRelay();
    const report = await run(chain, relay);
    expect(chain.calls).toEqual(["closeFlow"]);
    expect(report.problems.join(" ")).toContain("maxSpotDeviation");
    expect(report.problems.join(" ")).toContain("No action is needed.");
    expect(report.problems.join(" ")).not.toContain("Recovery");
    expect(relay.published).toEqual([]);
  });

  test("leaves a flow signed differently alone and publishes nothing for it", async () => {
    const view = baseView();
    view.flow = { ...flowOpenedAt(view, T0 - 600n), id: ("0x" + "99".repeat(32)) as Hash };
    const chain = new FakeChain(view), relay = new FakeRelay();
    chain.last = Number(T0 - 60n);
    const report = await run(chain, relay);
    expect(chain.calls).toEqual([]);
    expect(relay.published).toEqual([]);
    expect(report.notes.join(" ")).toContain("not signed with the keeper recipe");
  });

  test("waits quietly before activation and before the opening swap", async () => {
    for (const over of [{ phase: "Setup" as const }, { tradingOpen: false }]) {
      const chain = new FakeChain(baseView(over));
      const report = await run(chain, new FakeRelay());
      expect(chain.calls).toEqual([]);
      expect(report.problems).toEqual([]);
    }
  });

  test("refuses to act for a key that is not the vault's curator", async () => {
    const chain = new FakeChain(baseView({ curator: "0x00000000000000000000000000000000000000ff" }));
    const report = await run(chain, new FakeRelay());
    expect(chain.calls).toEqual([]);
    expect(report.problems[0]).toContain("is not the curator");
  });

  test("dry run sends, signs and publishes nothing", async () => {
    const view = baseView({ now: T0 + 3400n });
    view.flow = flowOpenedAt(view, T0);
    const chain = new FakeChain(view), relay = new FakeRelay();
    const report = await run(chain, relay, { dryRun: true });
    expect(chain.calls).toEqual([]);
    expect(relay.published).toEqual([]);
    expect(report.actions.join(" ")).toContain("Would close flow");
  });

  test("a relay outage is reported but the flow still rests", async () => {
    const chain = new FakeChain(baseView()), relay = new FakeRelay();
    relay.fail = true;
    const report = await run(chain, relay);
    expect(chain.calls[0]).toBe("openFlow:" + T0);
    expect(report.problems).toEqual(["Relay: Relay unavailable"]);
  });
});

describe("keeper heartbeat and balance", () => {
  function resting() {
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n);
    return new FakeChain(view);
  }
  test("no heartbeat while the latest keeper transaction is recent", async () => {
    const chain = resting();
    chain.last = Number(T0 - 600n);
    await run(chain, new FakeRelay());
    expect(chain.calls).not.toContain("heartbeat");
  });
  test("a heartbeat when the latest keeper transaction is older than 30 minutes", async () => {
    const chain = resting();
    chain.last = Number(T0) - keeperLimits.heartbeatSeconds - 1;
    await run(chain, new FakeRelay());
    expect(chain.calls).toContain("heartbeat");
  });
  test("without an explorer the keeper's own flow open time stands in", async () => {
    const chain = resting();
    await run(chain, new FakeRelay());
    expect(chain.calls).not.toContain("heartbeat");
  });
  test("a heartbeat when the keeper has never sent a transaction", async () => {
    const chain = resting();
    chain.last = null;
    await run(chain, new FakeRelay());
    expect(chain.calls).toContain("heartbeat");
  });
  test("low ETH is an alert", async () => {
    const chain = resting();
    chain.wei = keeperLimits.minEthWei - 1n;
    const report = await run(chain, new FakeRelay());
    expect(report.problems.join(" ")).toContain("below 0.005 ETH");
  });
});

describe("keeper awards", () => {
  function setup() {
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n);
    const chain = new FakeChain(view), relay = new FakeRelay();
    chain.last = Number(T0 - 600n);
    return { view, chain, relay };
  }
  test("never awards a quote first seen less than the grace period ago", async () => {
    const { view, chain, relay } = setup();
    relay.quotes = [quote("0x00000000000000000000000000000000000000b1", view)];
    const firstSeen: Record<string, number> = {};
    const report = await run(chain, relay, { firstSeen });
    expect(relay.awards).toEqual([]);
    expect(Object.values(firstSeen)).toEqual([Number(T0)]);
    expect(report.notes.join(" ")).toContain("grace period");
    chain.view.now += 239n;
    await run(chain, relay, { firstSeen });
    expect(relay.awards).toEqual([]);
  });

  test("awards the best valid quote once it is older than the grace period", async () => {
    const { view, chain, relay } = setup();
    const low = quote("0x00000000000000000000000000000000000000b1", view, { offeredBuy: String(1990n * WAD / 1000n) });
    const best = quote("0x00000000000000000000000000000000000000b2", view, { offeredBuy: String(1998n * WAD / 1000n) });
    const forged = quote("0x00000000000000000000000000000000000000b3", view, { offeredBuy: String(2n * WAD) });
    chain.badSignatures.add(forged.solver);
    const stale = quote("0x00000000000000000000000000000000000000b4", view, { remainingSell: String(3n * WAD), offeredBuy: String(3n * WAD) });
    const cheap = quote("0x00000000000000000000000000000000000000b5", view, { offeredBuy: String(1970n * WAD / 1000n) });
    const expiring = quote("0x00000000000000000000000000000000000000b6", view, { expiresAt: String(view.now + 300n + 60n), offeredBuy: String(1999n * WAD / 1000n) });
    relay.quotes = [low, best, forged, stale, cheap, expiring];
    const firstSeen: Record<string, number> = {};
    await run(chain, relay, { firstSeen });
    chain.view.now += 300n;
    const report = await run(chain, relay, { firstSeen });
    expect(relay.awards).toEqual(["room-" + (T0 - 600n)]);
    expect(chain.calls.filter((c) => c.startsWith("signAward"))).toEqual(["signAward:" + best.solver]);
    const skipped = report.notes.join(" ");
    expect(skipped).toContain("bad signature");
    expect(skipped).toContain("remainder public fills have changed");
    expect(skipped).toContain("below the signed minimum output");
    expect(skipped).toContain("expires before a solver could settle");
  });

  test("a desk keeper quote (45 minutes) survives late runs that lose a 20-minute quote", async () => {
    for (const [life, awarded] of [[1200n, false], [2700n, true]] as const) {
      const { view, chain, relay } = setup();
      relay.quotes = [quote("0x00000000000000000000000000000000000000b1", view, { expiresAt: String(view.now + life) })];
      const firstSeen: Record<string, number> = {};
      // Quoted just after a run; the next run starts 10 minutes late and first sees it, the one after is 5 minutes late.
      chain.view.now += 900n;
      await run(chain, relay, { firstSeen });
      expect(relay.awards).toEqual([]);
      chain.view.now += 600n;
      const report = await run(chain, relay, { firstSeen });
      expect(relay.awards.length).toBe(awarded ? 1 : 0);
      if (!awarded) expect(report.notes.join(" ")).toContain("expires before a solver could settle");
    }
  });

  test("an awarded request is left alone", async () => {
    const { view, chain, relay } = setup();
    relay.quotes = [quote("0x00000000000000000000000000000000000000b1", view)];
    relay.awardedTo = "0x00000000000000000000000000000000000000b1";
    await run(chain, relay, { firstSeen: { anything: 0 }, awardGraceSeconds: 0 });
    expect(relay.awards).toEqual([]);
  });

  test("refuses a quote that would cost the vault more than the signed action cost", () => {
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n);
    const rfq = { intent: restingIntent(view, domain)! } as ExternalRfq;
    // Selling 2 token0 at the 1.99 floor costs 0.025 token1 against a 1.0075 reference: exactly the limit.
    const atLimit = quote("0x00000000000000000000000000000000000000b1", view, { offeredBuy: String(199n * WAD / 100n) });
    view.referencePriceWad = 10075n * WAD / 10000n;
    expect(quoteTermsProblem(rfq, atLimit, view)).toBeNull();
    view.referencePriceWad += 10n ** 15n;
    expect(quoteTermsProblem(rfq, atLimit, view)).toBe("costs the vault more than the signed action cost");
  });
});

describe("keeper identity and wiring", () => {
  test("the recipe matches script/DemoLifecycle.s.sol", () => {
    const script = readFileSync(new URL("../../script/DemoLifecycle.s.sol", import.meta.url), "utf8");
    expect(script).toContain("uint256 constant FLOW_SELL = 2 ether;");
    expect(script).toContain("uint64 constant FLOW_TTL = 1 hours;");
    expect(keeperRecipe.ttl).toBe(3600n);
    expect(keeperRecipe.centreStep).toBe(10n ** 14n);
    expect(script).toContain("uint256 constant CENTRE_STEP = 1e14;");
    expect(script).toContain("uint256 constant BAND_DIVISOR = " + keeperRecipe.bandDivisor + ";");
    expect(script).toContain("uint256 constant FLOOR_BPS = " + keeperRecipe.floorBps + ";");
    expect(keeperRecipe.maxActionCost).toBe(WAD / 40n);
    expect(script).toContain("uint256 constant MAX_ACTION_COST = 0.025 ether;");
    expect(script).toContain("uint256 constant IDLE_SWITCH_BPS = " + keeperRecipe.idleSwitchBps + ";");
    expect(script).toContain("nonce: validAfter,");
    // The band and both sides' minimum output, as keeperTerms computes them.
    expect(script).toContain("minPriceWad: centre - centre / BAND_DIVISOR,");
    expect(script).toContain("maxPriceWad: centre + centre / BAND_DIVISOR");
    expect(script).toContain("? sellAmount * centre * FLOOR_BPS / (10_000 * 1 ether)");
    expect(script).toContain(": sellAmount * 1 ether * FLOOR_BPS / (10_000 * centre),");
    expect(script).toContain("uint256 centre = price - price % CENTRE_STEP;");
    // The side: a heavy idle token first, then token0 above tick 0.
    expect(script).toContain("if (idle0 > heavy || idle1 > heavy) return idle0 >= idle1;");
    expect(script).toContain("return referenceTick > 0;");
    // The relay listing and the keeper card mark keeper rooms by the same recipe, from the SDK.
    const relay = readFileSync(new URL("../../web/lib/pair-observer.ts", import.meta.url), "utf8");
    expect(relay).toContain("isKeeperRecipe(call.args[0])");
    const board = readFileSync(new URL("../../web/lib/solver-board-http.ts", import.meta.url), "utf8");
    expect(board).toContain("isKeeperRecipe(intent)");
    const rehearsal = readFileSync(new URL("../../web/scripts/rehearse-fork-workspace.mjs", import.meta.url), "utf8");
    expect(rehearsal).toContain("keeperSellsToken0(");
    expect(rehearsal).toContain("keeperTerms(keeperCentre(");
    // The app's "why no order rests" copy has the same two holds as driftReason and no fixed band.
    const order = readFileSync(new URL("../../web/lib/keeper-order.ts", import.meta.url), "utf8");
    expect(order).not.toContain("keeperBand");
    expect(order).toContain("v.positionLower");
    const view = baseView();
    view.flow = flowOpenedAt(view, T0 - 600n);
    expect(restingIntent(view, domain)).toEqual(keeperIntent(view, T0 - 600n));
    view.flow = flowOpenedAt(view, T0 - 600n, 0n, false);
    expect(restingIntent(view, domain)).toEqual(keeperIntent(view, T0 - 600n, keeperRecipe.sellAmount, false));
  });

  test("the heartbeat satisfies the web app's keeper-health check", () => {
    const web = readFileSync(new URL("../../web/lib/pair-observer.ts", import.meta.url), "utf8");
    expect(web).toContain("export const keeperMinWei = 5_000_000_000_000_000n;");
    expect(keeperLimits.minEthWei).toBe(5_000_000_000_000_000n);
    expect(web).toContain("/api/v2/addresses/${keeper}/transactions?filter=from");
    expect(web).toContain("const keeperRunSeconds = 5 * 60;");
    expect(web).toContain("export const keeperQuietSeconds = 60 * 60 + 6 * keeperRunSeconds;");
    // Two missed runs after a heartbeat still leave the check green.
    expect(keeperLimits.heartbeatSeconds + 2 * 5 * 60).toBeLessThan(60 * 60 + 6 * 5 * 60);
    expect(keeperExplorerUrl("https://unichain-sepolia.blockscout.com", keeper))
      .toBe("https://unichain-sepolia.blockscout.com/api/v2/addresses/" + keeper + "/transactions?filter=from");
  });

  test("reads the latest sent transaction the way the web check does", async () => {
    const stub = (body: unknown, ok = true) => (async () => Response.json(body, { status: ok ? 200 : 503 })) as unknown as typeof fetch;
    const items = [
      { timestamp: "2026-12-03T10:00:00Z", from: { hash: "0x00000000000000000000000000000000000000aa" } },
      { timestamp: "2026-12-03T09:00:00Z", from: { hash: keeper.toLowerCase() } },
    ];
    expect(await explorerLastSent("https://x", keeper, stub({ items }))).toBe(Date.parse("2026-12-03T09:00:00Z") / 1000);
    expect(await explorerLastSent("https://x", keeper, stub({ items: [] }))).toBeNull();
    expect(await explorerLastSent("https://x", keeper, stub({}, false))).toBeUndefined();
  });

  test("the relay create key is stable for one key and differs between keys", async () => {
    const a = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const b = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const first = await relayCreateKey(a), again = await relayCreateKey(a);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(again).toBe(first);
    expect(await relayCreateKey(b)).not.toBe(first);
    expect(await relayCreateKey(a, "CD".repeat(32))).toBe("cd".repeat(32));
    await expect(relayCreateKey(a, "xyz")).rejects.toThrow("64 hex");
  });

  test("the relay client posts a public request with the create key and no Origin", async () => {
    const seen: Request[] = [];
    const fetcher = (async (input: URL, init: RequestInit) => {
      seen.push(new Request(input, init));
      return Response.json({ id: "a".repeat(48) }, { status: 201 });
    }) as unknown as typeof fetch;
    const id = await httpRelay("https://usevennor.vercel.app", fetcher).publish({ schema: "vennor-rfq/1" } as ExternalRfq, "ab".repeat(32));
    expect(id).toBe("a".repeat(48));
    expect(seen[0]!.url).toBe("https://usevennor.vercel.app/api/solver-rfqs");
    expect(seen[0]!.headers.get("x-vennor-public")).toBe("1");
    expect(seen[0]!.headers.get("x-vennor-create-key")).toBe("ab".repeat(32));
    expect(seen[0]!.headers.get("origin")).toBeNull();
    const refused = (async () => Response.json({ error: "This request already has a private invite." }, { status: 409 })) as unknown as typeof fetch;
    await expect(httpRelay("https://x", refused).publish({} as ExternalRfq, "ab".repeat(32)))
      .rejects.toThrow("HTTP 409: This request already has a private invite.");
  });
});
