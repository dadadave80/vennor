import { describe, expect, test } from "bun:test";
import { isKeeperRecipe, keeperCentre, keeperCentres, keeperRecipe, keeperSellsToken0, keeperTerms } from "../src/keeper-recipe";

const WAD = 10n ** 18n;

describe("keeper recipe", () => {
  test("centres the band on the reference rounded down to 0.0001, 0.5% either side, with a 99.5% floor", () => {
    const price = 1_003_901_469_183_967_064n;
    const centre = keeperCentre(price);
    expect(centre).toBe(1_003_900_000_000_000_000n);
    const t0 = keeperTerms(centre, true, 2n * WAD), t1 = keeperTerms(centre, false, 2n * WAD);
    expect(t0.minPriceWad).toBe(centre - centre / 200n);
    expect(t0.maxPriceWad).toBe(centre + centre / 200n);
    expect(t0.minBuyAmount).toBe(2n * centre * 9950n / 10_000n);
    expect(t1.minBuyAmount).toBe(2n * WAD * WAD * 9950n / (10_000n * centre));
  });

  test("the worst settlement inside the band costs about 1% of the notional, under the signed cap", () => {
    // tick 1200 (the position range's edge) is a price of about 1.1275.
    for (const price of [WAD, 11275n * WAD / 10_000n, 8869n * WAD / 10_000n]) {
      const c = keeperCentre(price);
      const sell0 = keeperTerms(c, true, keeperRecipe.sellAmount), sell1 = keeperTerms(c, false, keeperRecipe.sellAmount);
      // token0 sold at the floor, marked at the top of the band; token1 sold at the floor, marked at the bottom.
      const loss0 = keeperRecipe.sellAmount * sell0.maxPriceWad / WAD - sell0.minBuyAmount;
      const loss1 = keeperRecipe.sellAmount - sell1.minBuyAmount * sell1.minPriceWad / WAD;
      for (const loss of [loss0, loss1]) expect(loss).toBeLessThan(keeperRecipe.maxActionCost);
      expect(loss0 * 1000n / (keeperRecipe.sellAmount * c / WAD)).toBe(10n);
    }
    // 96 settlements a day for a year at the cap stay inside the 1,000 budget.
    expect(keeperRecipe.maxActionCost * 96n * 365n).toBeLessThan(1000n * WAD);
  });

  test("candidate centres start at the open price and cover 1% either way", () => {
    const price = 1_002_000_000_000_000_000n, list = keeperCentres(price);
    expect(list[0]).toBe(price);
    expect(list.slice(1, 3)).toEqual([price + 10n ** 14n, price - 10n ** 14n]);
    expect(list).toContain(price - price / 100n + (price / 100n) % 10n ** 14n);
    expect(list.length).toBe(2 * 100 + 1);
  });

  test("recognises its own intents and nothing else", () => {
    const c = keeperCentre(997_000_123n * 10n ** 9n);
    const terms = keeperTerms(c, false, keeperRecipe.sellAmount);
    const intent = { nonce: "100", validAfter: "100", deadline: "3700", sellToken0: false, sellAmount: String(keeperRecipe.sellAmount),
      ...Object.fromEntries(Object.entries(terms).map(([k, v]) => [k, String(v)])) } as Parameters<typeof isKeeperRecipe>[0];
    expect(isKeeperRecipe(intent)).toBe(true);
    expect(isKeeperRecipe({ ...intent, deadline: "1600" })).toBe(false);
    expect(isKeeperRecipe({ ...intent, nonce: "7" })).toBe(false);
    expect(isKeeperRecipe({ ...intent, minBuyAmount: String(BigInt(intent.minBuyAmount) - 1n) })).toBe(false);
    expect(isKeeperRecipe({ ...intent, minPriceWad: String(99n * 10n ** 16n), maxPriceWad: String(101n * 10n ** 16n) })).toBe(false);
  });

  test("sells the rich token, and a heavy idle token first", () => {
    const flat = { referencePriceWad: WAD, idle: [0n, 0n] as const, assets: [10_000n * WAD, 10_000n * WAD] as const };
    expect(keeperSellsToken0({ ...flat, referenceTick: 5 })).toBe(true);
    expect(keeperSellsToken0({ ...flat, referenceTick: 0 })).toBe(false);
    expect(keeperSellsToken0({ ...flat, referenceTick: -5 })).toBe(false);
    // 2,100 bps of the vault idle in token0 at tick -100: sell token0 anyway.
    expect(keeperSellsToken0({ ...flat, referenceTick: -100, idle: [4200n * WAD, 0n] })).toBe(true);
    expect(keeperSellsToken0({ ...flat, referenceTick: 100, idle: [0n, 4200n * WAD] })).toBe(false);
    expect(keeperSellsToken0({ ...flat, referenceTick: -100, idle: [3900n * WAD, 0n] })).toBe(false);
  });
});
