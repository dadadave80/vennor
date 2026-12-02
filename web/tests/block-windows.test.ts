import { expect, test } from "bun:test";
import { recentWindows } from "../lib/block-windows";
test("recent event windows are gapless and fit the testnet provider inclusive block cap", () => {
  expect(recentWindows(0n)).toEqual([{ fromBlock: 0n, toBlock: 0n }]);
  expect(recentWindows(1_000n)).toEqual([{ fromBlock: 0n, toBlock: 999n }, { fromBlock: 1_000n, toBlock: 1_000n }]);
  expect(recentWindows(7_000n)).toEqual([{ fromBlock: 5_001n, toBlock: 6_000n }, { fromBlock: 6_001n, toBlock: 7_000n }]);
});
