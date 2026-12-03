import { expect, test } from "bun:test";
import { compareWait } from "../lib/wait-comparison";

test("waiting can lose, break even, or beat the immediate sale on the same 1 WETH", () => {
  for (const [fill, proceeds, difference] of [
    [0, 197700, -1200], [60, 198900, 0], [75, 199200, 300], [100, 199700, 800],
  ] as const) {
    const result = compareWait(fill);
    expect(result.immediateCents).toBe(198900);
    expect(result.waitCents).toBe(proceeds);
    expect(result.differenceCents).toBe(difference);
    expect(result.publicCents + result.solverCents - 300).toBe(proceeds);
  }
});
