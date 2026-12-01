import { expect, test } from "bun:test";
import { GAS_MARGIN_BPS, withGasMargin } from "../src";

test("the send margin adds 20%, rounds up and covers the measured next-block settlement", () => {
  expect(GAS_MARGIN_BPS).toBe(2_000n);
  expect(withGasMargin(1_000_000n)).toBe(1_200_000n);
  expect(withGasMargin(1n)).toBe(2n);
  // Report 28: estimated at 905,691 in the fill's block; the same calldata needed 907,055 one block later.
  expect(withGasMargin(905_691n)).toBeGreaterThan(907_055n);
  // test/HookReadGas.t.sol: executeSingle used 1,007,221 in the mark's block and 1,008,713 one block later.
  expect(withGasMargin(1_007_221n)).toBeGreaterThan(1_008_713n);
  expect(() => withGasMargin(0n)).toThrow();
});
