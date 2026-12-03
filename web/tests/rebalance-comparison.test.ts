import { expect, test } from "bun:test";
import { compareRebalance, recordedFillBps } from "../lib/rebalance-comparison";

test("the recorded split reproduces both mined legs to the atom", () => {
  const result = compareRebalance(recordedFillBps, "1.0004");
  expect(result.publicSold).toBe(249249855290639131n);
  expect(result.solverSold).toBe(1750750144709360869n);
  expect(result.waitProceeds).toBe(2000925219723831807n);
  expect(result.nowProceeds).toBe(2000800000000000000n);
});

test("waiting can lose or win under the same hypothetical immediate price", () => {
  const none = compareRebalance(0, "1.0004"), all = compareRebalance(10000, "1.0004");
  expect(none.publicSold).toBe(0n);
  expect(all.solverSold).toBe(0n);
  expect(none.waitProceeds < none.nowProceeds!).toBe(true);
  expect(all.waitProceeds > all.nowProceeds!).toBe(true);
  expect(compareRebalance(recordedFillBps, "1.1").nowProceeds).toBe(2200000000000000000n);
});

test("an invalid hypothetical price leaves the immediate comparison blank", () => {
  for (const price of ["", "0", "-1", "1e9", "0.00000000000000000001"]) {
    expect(compareRebalance(5000, price).nowProceeds).toBeNull();
  }
});

test("invalid participation cannot produce negative inventory", () => {
  for (const share of [-1, 10001, NaN, 0.5]) expect(() => compareRebalance(share, "1")).toThrow(RangeError);
});
