import { expect, test } from "bun:test";
import { findOverlap, readTape } from "../lib/overlap";
import exampleA from "../public/request-tape-a.json";
import exampleB from "../public/request-tape-b.json";

const left = exampleA.requests[0], right = exampleB.requests[0];
function check(a = {}, b = {}) {
  return findOverlap(
    readTape({ ...exampleA, requests: [{ ...left, ...a }] }),
    readTape({ ...exampleB, requests: [{ ...right, ...b }] }),
  );
}

test("multiple possible counterparts count the vault's request once, preserving exact limits and cutoffs", () => {
  const result = findOverlap(readTape(exampleA), readTape(exampleB));
  expect(result.vaults.map(v => [v.total, v.withCandidate])).toEqual([[3, 1], [3, 2]]);
  expect(result.candidates).toHaveLength(2);
  expect(result.candidates[0]).toEqual({
    sellerVault: "Alder", sellerRequest: "A-01", buyerVault: "Birch", buyerRequest: "B-01",
    maxSizeWeth: "0.5", minUsdcPerWeth: "1998", maxUsdcPerWeth: "2001.5",
    fromUtc: "2026-11-01T10:00:10.000Z", untilUtc: "2026-11-01T10:00:30.000Z",
  });
  expect(result.candidates[1].maxSizeWeth).toBe("0.7");
  expect(findOverlap(readTape(exampleB), readTape(exampleA)).candidates).toEqual(result.candidates);
});

test("windows are half-open, may end simultaneously, and obey the latest tolerated waiting time", () => {
  expect(check({}, { readyAtUtc: "2026-11-01T10:00:30Z" }).candidates).toHaveLength(0);
  expect(check({ maxWaitSeconds: 60 }, { readyAtUtc: left.expiresAtUtc, expiresAtUtc: "2026-11-01T10:02:00Z" }).candidates).toHaveLength(0);
  expect(check({}, { expiresAtUtc: "2026-11-01T10:00:30Z" }).candidates).toHaveLength(1);
  expect(check({ maxWaitSeconds: 0 }, {}).candidates).toHaveLength(0);
  expect(check({}, { readyAtUtc: "2026-11-01T10:00:29.999Z" }).candidates[0].fromUtc).toBe("2026-11-01T10:00:29.999Z");
  expect(check({}, { side: "sell" }).candidates).toHaveLength(0);
  const empty = findOverlap(readTape({ ...exampleA, requests: [] }), readTape(exampleB));
  expect(empty.candidates).toHaveLength(0);
  expect(empty.vaults[0]).toMatchObject({ total: 0, withCandidate: 0 });
});

test("equal limit prices qualify, sub-atom price precision is rejected, and large sizes remain exact", () => {
  const price = "1000000000000000000.000001";
  const size = "12345678901234567890.000000000000000001";
  expect(check({ limitUsdcPerWeth: price, sizeWeth: size }, { limitUsdcPerWeth: price, sizeWeth: size }).candidates[0])
    .toMatchObject({ minUsdcPerWeth: price, maxUsdcPerWeth: price, maxSizeWeth: size });
  expect(check({ limitUsdcPerWeth: price }, { limitUsdcPerWeth: "1000000000000000000" }).candidates).toHaveLength(0);
  expect(() => check({ limitUsdcPerWeth: "1999.0000001" })).toThrow("decimal");
});

test("mismatched markets, duplicate vaults, invalid provenance and malformed requests are rejected", () => {
  const a = readTape(exampleA);
  for (const patch of [{ chainId: "1" }, { poolId: "0x" + "1".repeat(64) }, { vault: exampleA.vault.toLowerCase() }]) {
    expect(() => findOverlap(a, readTape({ ...exampleB, ...patch }))).toThrow();
  }
  for (const patch of [{ base: "ETH" }, { quote: "EUR" }, { schema: 1 }, { chainId: 31337 }, { poolId: "0x1234" },
    { origin: "verified" }, { requests: [left, left] }, { requests: Array(65).fill(left) }]) {
    expect(() => readTape({ ...exampleA, ...patch })).toThrow();
  }
  for (const patch of [{ sizeWeth: "0" }, { sizeWeth: "1e-2" }, { sizeWeth: 1.2 }, { sizeWeth: "0.0000000000000000001" },
    { readyAtUtc: "2026-02-30T10:00:00Z" }, { readyAtUtc: "2026-11-01T10:00:00" }, { expiresAtUtc: left.readyAtUtc },
    { maxWaitSeconds: -1 }, { maxWaitSeconds: 0.5 }, { limitUsdcPerWeth: "0" }, { side: "both" }, { id: "" }]) {
    expect(() => check(patch)).toThrow();
  }
});

test("file-open time caps even a future declared observation horizon for operator tapes", () => {
  const opened = "2026-11-01T10:00:15.250Z";
  const op = { ...exampleA, origin: "operator", observedThroughUtc: "2099-01-01T00:00:00Z" };
  expect(() => readTape(op)).toThrow("file-open time");
  expect(() => readTape(op, "today")).toThrow("UTC");
  const a = readTape(op, opened);
  const b = readTape({ ...exampleB, origin: "operator", observedThroughUtc: undefined }, "2026-11-02T00:00:00Z");
  const result = findOverlap(a, b);
  expect(result.asOfUtc).toBe(opened);
  expect(result.provenance).toBe("operator");
  expect(result.vaults.map(v => [v.total, v.readyBeforeCutoff, v.withCandidate])).toEqual([[3, 1, 1], [3, 1, 1]]);
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].untilUtc).toBe(opened);
  expect(findOverlap(b, a).asOfUtc).toBe(opened);
});

test("mixed-source replay observes the earliest declared cutoff and excludes requests ready exactly there", () => {
  const b = readTape(exampleB);
  const a = readTape({ ...exampleA, origin: "operator", observedThroughUtc: "2026-11-01T10:00:10Z" }, "2026-11-01T10:04:00Z");
  const mixed = findOverlap(a, b);
  expect(mixed.provenance).toBe("mixed");
  expect(mixed.asOfUtc).toBe("2026-11-01T10:00:10.000Z");
  expect(mixed.candidates).toHaveLength(0);
  expect(mixed.vaults[1]).toMatchObject({ total: 3, readyBeforeCutoff: 0, withCandidate: 0 });
  const before = readTape({ ...exampleB, origin: "operator" }, "2026-10-31T23:59:59Z");
  expect(findOverlap(a, before).vaults.map(v => v.readyBeforeCutoff)).toEqual([0, 0]);
  expect(findOverlap(readTape(exampleA), b).asOfUtc).toBe("2026-11-01T10:05:00.000Z");
});
