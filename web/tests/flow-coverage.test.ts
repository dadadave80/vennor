import { expect, test } from "bun:test";
import study from "../public/flow-coverage.json";
import { bps, duration, percent, readFlowCoverage } from "../lib/flow-coverage";

test("the published study parses and still states what the landing page repeats", () => {
  const coverage = readFlowCoverage(study);
  expect(coverage.totals).toMatchObject({ rebalances: 975, managers: 115, managersWithLegs: 109, legs: 657, inferredLegs: 330 });
  expect(percent(coverage.totals.inferredLegUsdShare)).toBe("42.7%");
  expect([coverage.placeboHigher, coverage.cells]).toEqual([4, 12]);
  expect(coverage.windows).toEqual([1, 5, 30, 60]);
  expect(coverage.pools.map(p => p.label)).toEqual(["USDC/WETH 0.05%", "WETH/USDT 0.3%", "USDC/WETH 0.3%"]);
  expect(coverage.caveats).toEqual(study.caveats);
  expect(coverage.caveats.some(c => c.includes("It does not measure what a resting order would have saved them."))).toBe(true);
});

test("a study file without caveats is refused", () => {
  const { caveats: _, ...without } = structuredClone(study);
  for (const value of [without, { ...study, caveats: [] }, { ...study, caveats: [""] }, { ...study, caveats: "none" }]) {
    expect(() => readFlowCoverage(value)).toThrow("caveats");
  }
});

test("malformed figures are refused", () => {
  const pool = study.pools[0];
  for (const value of [
    { ...study, schema: "vennor.flow-coverage.v2" },
    { ...study, totals: { ...study.totals, legs: -1 } },
    { ...study, totals: { ...study.totals, inferredLegUsdShare: 1.5 } },
    { ...study, pools: [{ ...pool, swapFlowCoverage: { ...pool.swapFlowCoverage, "60": 1.01 } }, ...study.pools.slice(1)] },
    { ...study, pools: [{ ...pool, placeboCoverage: { "1": 0.5 } }, ...study.pools.slice(1)] },
    { ...study, pools: [{ ...pool, key: "unknown" }, ...study.pools.slice(1)] },
  ]) expect(() => readFlowCoverage(value)).toThrow();
});

test("shares keep one decimal so near-complete coverage never prints as complete", () => {
  expect(percent(0.999461)).toBe("99.9%");
  expect(percent(1)).toBe("100.0%");
  expect(percent(0.0001, 2)).toBe("0.01%");
  expect([duration(24), duration(642)]).toEqual(["24 s", "10 min 42 s"]);
  expect(bps(31)).toBe("31.0 bps");
});
