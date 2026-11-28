import { expect, test } from "bun:test";
import { humanPriceToAtomicWad, settlementAmounts } from "../src/units";
import { isUint } from "../src/validation";

test("human prices follow sorted token decimals in each orientation", () => {
  expect(humanPriceToAtomicWad({ numerator: "2000", denominator: "1" }, 18, 6)).toBe(2_000_000_000n);
  expect(humanPriceToAtomicWad({ numerator: "1", denominator: "2000" }, 6, 18)).toBe(5n * 10n ** 26n);
  expect(humanPriceToAtomicWad({ numerator: "1", denominator: "1000000" }, 18, 6)).toBe(1n);
  const scale = (10n ** 100n).toString();
  expect(humanPriceToAtomicWad({ numerator: scale, denominator: scale }, 18, 6)).toBe(1_000_000n);
  const max = (1n << 256n) - 1n;
  expect(humanPriceToAtomicWad({ numerator: max.toString(), denominator: "1000000000000000000" }, 18, 18))
    .toBe(max);
});

test("invalid units, noncanonical numerals, overflow and inexact prices fail closed", () => {
  for (const input of ["", " 1", "1\n", "01", "0x1", "+1", "-0", "-1", "2.0", "1e2", "9".repeat(79)]) {
    expect(isUint(input)).toBe(false);
    expect(() => humanPriceToAtomicWad({ numerator: input, denominator: "1" }, 6, 18)).toThrow();
  }
  for (
    const [n, d] of [["0", "1"], ["1", "0"], ["1", "03"], ["1", "3"], ["1", "1000001"], ["9".repeat(77), "1"]]
  ) {
    expect(() => humanPriceToAtomicWad({ numerator: n, denominator: d }, 18, 6)).toThrow();
  }
  for (const decimals of [-1, 6.5, 256, NaN]) {
    expect(() => humanPriceToAtomicWad({ numerator: "1", denominator: "1" }, decimals, 18)).toThrow();
  }
});

test("gross fill is in the bought token and explicit fee always debits token1", () => {
  expect(settlementAmounts(true, 10n, 20n, 3n)).toEqual({
    buyAmountGross: 20n,
    explicitFeeQuote: 3n,
    delta0: -10n,
    delta1: 17n,
  });
  expect(settlementAmounts(false, 10n, 20n, 3n)).toEqual({
    buyAmountGross: 20n,
    explicitFeeQuote: 3n,
    delta0: 20n,
    delta1: -13n,
  });
  expect(settlementAmounts(true, 0n, 0n, 3n).delta1).toBe(-3n);
  expect(() => settlementAmounts(true, -1n, 20n, 3n)).toThrow();
  expect(() => settlementAmounts(true, 1n, 1n << 256n, 0n)).toThrow();
});
