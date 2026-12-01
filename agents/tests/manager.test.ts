import { expect, test } from "bun:test";
import { validateDecisionRecord } from "@vennor/sdk";
import { configHashFor, decide, type StrategyConfig, validateStrategyConfig } from "../src/manager";
import { managerFixture } from "./fixtures";

test("the same authorized inventory objective reproduces an exact bounded request", () => {
  const { snapshot, config } = managerFixture();
  const decision = decide(snapshot, config, "7");
  expect(decision).toEqual(decide(snapshot, config, "7"));
  expect(validateDecisionRecord(decision).ok).toBe(true);
  expect(decision.action).toBe("propose-rebalance");
  expect(decision.intent!.nonce).toBe("7");
  expect(decision.intent!.sellToken0).toBe(true);
  expect(decision.intent!.sellAmount).toBe(config.maxSellToken0);
  expect(decision.intent!.minBuyAmount).toBe("1996000000");
  const changedNonce = decide(snapshot, config, "8");
  expect(changedNonce.rootRequestId).toBe(decision.rootRequestId);
  expect(changedNonce.requestId).not.toBe(decision.requestId);
});

test("a recenter request moves its own range with zero inventory trade", () => {
  const { snapshot, config } = managerFixture("recenter");
  const request = decide(snapshot, config);
  expect(request.action).toBe("propose-rebalance");
  expect(request.intent!.sellAmount).toBe("0");
  expect(request.intent!.minBuyAmount).toBe("0");
  expect(Math.abs(request.intent!.lower % snapshot.market.tickSpacing)).toBe(0);
  const centered = {
    ...snapshot,
    position: { ...snapshot.position, lower: request.intent!.lower, upper: request.intent!.upper },
  };
  const hold = decide(centered, config);
  expect(hold.action).toBe("hold");
  expect(hold.intent).toBe(null);
});

test("unknown, partial, expired and misbound inputs never create a tradable intent", () => {
  const { snapshot, config } = managerFixture();
  for (
    const c of [
      null,
      {},
      { ...config, unknown: "sign" },
      { ...config, maxSlippageBps: "10001" },
      { ...config, authority: null },
      { ...config, maxSellToken0: "1" },
      { ...config, policyHash: "0x" + "f".repeat(64) },
    ]
  ) {
    const refused = decide(snapshot, c);
    expect(refused.action).toBe("insufficient-data");
    expect(refused.intent).toBe(null);
    expect(validateDecisionRecord(refused).ok).toBe(true);
  }
  for (
    const s of [{ ...snapshot, source: undefined }, { ...snapshot, managementPaused: true }, {
      ...snapshot,
      market: { ...snapshot.market, oracleUpdatedAt: "1" },
    }, { ...snapshot, lastRebalanceAt: snapshot.market.block.timestamp }]
  ) {
    expect(decide(s, config).intent).toBe(null);
  }
});

test("holds within its inventory target and clips contrary imbalances independently", () => {
  const { snapshot, config } = managerFixture();
  const stable = { ...config, targetBaseBps: "5000" };
  stable.configHash = configHashFor(stable);
  expect(decide(snapshot, stable).action).toBe("hold");
  const underweight = { ...snapshot, assets: { token0: "1000000000000000000", token1: "40000000000" } };
  const decision = decide(underweight, config);
  expect(decision.intent!.sellToken0).toBe(false);
  expect(decision.intent!.sellAmount).toBe(config.maxSellToken1);
  expect(decision.intent!.minBuyAmount).toBe("998000000000000000");
  expect(validateStrategyConfig({ ...config, pluginVersion: "unapproved" }).ok).toBe(false);
});

test("bounds a late proposal by remaining time and immutable cost constraints", () => {
  const { snapshot, config } = managerFixture();
  snapshot.remainingBudgetQuote = "13";
  const time = BigInt(snapshot.policy.expiry) - 1n;
  snapshot.market.block.timestamp = String(time);
  snapshot.market.oracleUpdatedAt = String(time);
  const decision = decide(snapshot, config);
  expect(decision.intent?.deadline).toBe(snapshot.policy.expiry);
  expect(decision.intent?.maxActionCostQuote).toBe("13");
  expect(decision.intent?.maxExplicitFeeQuote).toBe("13");
  expect(decision.maxMatchWaitMs).toBe("999");
  snapshot.market.block.timestamp = snapshot.policy.expiry;
  expect(decide(snapshot, config).action).toBe("hold");
  expect(decision.market!.block.timestamp).toBe(String(time));
});

test("refreshing the same objective retains its economic root across block cutoffs", () => {
  const { snapshot, config } = managerFixture();
  const first = decide(snapshot, config, "4");
  snapshot.market.block.number = "11";
  snapshot.market.block.hash = ("0x" + "f".repeat(64)) as `0x${string}`;
  snapshot.market.block.timestamp = String(BigInt(snapshot.market.block.timestamp) + 1n);
  const refresh = decide(snapshot, config, "5");
  expect(first.rootRequestId).toBe(refresh.rootRequestId);
  expect(first.requestId).not.toBe(refresh.requestId);
  expect(decide(snapshot, config, "-1").action).toBe("insufficient-data");
});

type Snapshot = ReturnType<typeof managerFixture>["snapshot"];
/** The fixture as a hook-referenced pair: trading opened, an outside price observed at the cutoff. */
function hookPair(outsidePriceWad = "2002000000") {
  const { snapshot, config } = managerFixture();
  const hooked: Snapshot = structuredClone(snapshot);
  hooked.market.oracle = hooked.market.hook;
  hooked.openedAt = String(BigInt(hooked.market.block.timestamp) - 100n);
  hooked.outside = { priceWad: outsidePriceWad, observedAt: hooked.market.block.timestamp };
  const banded = { ...config, priceBandBps: "20", outsidePriceMaxAge: "30" };
  banded.configHash = configHashFor(banded);
  return { snapshot, config, hooked, banded };
}

test("on a hook-referenced pair the band and minimum output centre on the outside price, not the hook's", () => {
  const { hooked, banded } = hookPair();
  const proposed = decide(hooked, banded, "3");
  expect(proposed.action).toBe("propose-rebalance");
  expect(validateDecisionRecord(proposed).ok).toBe(true);
  const outside = 2002000000n;
  // Sells one token0 at the outside price less 20 bps of slippage: 2002e6 * 0.998.
  expect(proposed.intent!.minBuyAmount).toBe("1997996000");
  expect(proposed.intent!.minPriceWad).toBe(String(outside * 9980n / 10000n));
  expect(proposed.intent!.maxPriceWad).toBe(String(outside * 10020n / 10000n));
  // The hook's own price (2000e6) lies inside the band, 10 bps below its centre.
  expect(BigInt(proposed.intent!.minPriceWad)).toBeLessThanOrEqual(BigInt(hooked.market.priceWad));
  expect(proposed.fieldProvenance.outsidePrice?.basis).toBe("operator-confirmed");
  // Selling token1 divides by the outside price too.
  const buying = structuredClone(hooked);
  buying.assets = { token0: "1000000000000000000", token1: "40000000000" };
  const bought = decide(buying, banded, "3");
  expect(bought.intent!.sellToken0).toBe(false);
  expect(bought.intent!.minBuyAmount).toBe(
    String(BigInt(banded.maxSellToken1) * 10n ** 18n * 9980n / (outside * 10000n)),
  );
  // A narrow band no longer holds for a moving reference: the hook price inside it is enough to sign.
  const exact = hookPair("2000000000");
  const zero = { ...exact.banded, priceBandBps: "0" };
  zero.configHash = configHashFor(zero);
  expect(decide(exact.hooked, zero, "3").action).toBe("propose-rebalance");
});

test("on a hook-referenced pair the manager holds while closed, without a fresh outside price, or off band", () => {
  const { hooked, banded } = hookPair();
  const reasons = (s: Snapshot, c: StrategyConfig = banded) => {
    const d = decide(s, c, "3");
    expect(validateDecisionRecord(d).ok).toBe(true);
    expect(d.intent).toBe(null);
    return [d.action, ...d.reasons];
  };
  const closed = structuredClone(hooked);
  closed.openedAt = "0";
  expect(reasons(closed)).toEqual(["hold", "pool-not-open"]);
  delete closed.openedAt;
  expect(reasons(closed)).toEqual(["hold", "pool-not-open"]);

  const missing = structuredClone(hooked);
  delete missing.outside;
  expect(reasons(missing)).toEqual(["hold", "outside-price-missing"]);
  const { outsidePriceMaxAge: _, ...unbounded } = banded;
  expect(reasons(hooked, { ...unbounded, configHash: configHashFor(unbounded) })).toEqual([
    "hold",
    "outside-price-max-age-missing",
  ]);

  const stale = structuredClone(hooked);
  stale.outside!.observedAt = String(BigInt(stale.market.block.timestamp) - 31n);
  expect(reasons(stale)).toEqual(["hold", "outside-price-stale"]);
  stale.outside!.observedAt = String(BigInt(stale.market.block.timestamp) - 30n);
  expect(decide(stale, banded, "3").action).toBe("propose-rebalance");
  const ahead = structuredClone(hooked);
  ahead.outside!.observedAt = String(BigInt(ahead.market.block.timestamp) + 1n);
  expect(reasons(ahead)).toEqual(["hold", "outside-price-after-cutoff"]);
  const malformed = structuredClone(hooked);
  malformed.outside!.priceWad = "0";
  expect(reasons(malformed)).toEqual(["insufficient-data", "invalid-outside-price"]);

  // The hook's price (2000e6) is 25 bps below an outside price of 2005e6, outside a 20 bps band.
  expect(reasons(hookPair("2005000000").hooked)).toEqual(["hold", "reference-outside-band"]);
  expect(reasons(hookPair("1995000000").hooked)).toEqual(["hold", "reference-outside-band"]);
});

test("external-oracle pairs ignore the outside price and keep the zero-width band on their oracle", () => {
  const { snapshot, config, banded } = hookPair();
  const plain = decide(snapshot, config, "3");
  expect(plain.action).toBe("propose-rebalance");
  expect(plain.intent!.minPriceWad).toBe(snapshot.market.priceWad);
  expect(plain.intent!.maxPriceWad).toBe(snapshot.market.priceWad);
  const supplied = structuredClone(snapshot);
  supplied.outside = { priceWad: "2500000000", observedAt: "1" };
  expect(decide(supplied, config, "3")).toEqual(plain);
  const ageOnly = decide(snapshot, banded, "3");
  expect(ageOnly.intent!.minPriceWad).toBe(String(2000000000n * 9980n / 10000n));
  expect(ageOnly.fieldProvenance.outsidePrice).toBeUndefined();
});
