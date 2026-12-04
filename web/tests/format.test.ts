import { expect, test } from "bun:test";
import { compactDecimal, formatAmount, formatBps, formatFee, formatTimestamp, fullAmount, formatDecimal, vaultShareBps } from "../lib/format";

const tokens = (whole: string, decimals: number) => BigInt(whole) * 10n ** BigInt(decimals);

test("amounts round down, group thousands and trim zeros", () => {
  const atoms = 99_999999999999999999n;
  expect(formatAmount(atoms, 18)).toBe("99.999999");
  expect(fullAmount(atoms, 18)).toBe("99.999999999999999999");
  expect(formatAmount(0n, 18)).toBe("0");
  expect(formatAmount(0n, 6)).toBe("0");
  expect(formatAmount(1_234_567_890000n, 6)).toBe("1,234,567.89");
  expect(formatAmount(5n * 10n ** 18n, 18)).toBe("5");
  expect(formatAmount(1234567n, 6, 2)).toBe("1.23");
});

test("huge and tiny balances stay exact", () => {
  expect(formatAmount(10n ** 30n, 18)).toBe("1,000,000,000,000");
  expect(formatAmount(10n ** 30n, 6)).toBe("1,000,000,000,000,000,000,000,000");
  expect(fullAmount(10n ** 30n, 6)).toBe("1,000,000,000,000,000,000,000,000");
  expect(formatAmount(1n, 18)).toBe("<0.000001");
  expect(formatAmount(1n, 6)).toBe("0.000001");
  expect(formatAmount(-1_500000n, 6)).toBe("-1.5");
  expect(formatAmount(tokens("7", 6), 6, 0)).toBe("7");
});

test("fees keep six significant digits", () => {
  expect(formatFee(0n)).toBe("0 ETH");
  expect(formatFee(123_456_789_012_345n)).toBe("0.000123456 ETH");
  expect(formatFee(10n ** 18n)).toBe("1 ETH");
  expect(formatFee(1_234_567n * 10n ** 12n)).toBe("1.23456 ETH");
  expect(formatFee(21_000n)).toBe("0.000000000000021 ETH");
});

test("basis points and timestamps", () => {
  expect(formatBps(50)).toBe("0.5%");
  expect(formatBps(10_000n)).toBe("100%");
  expect(formatBps(1)).toBe("0.01%");
  expect(formatBps(0)).toBe("0%");
  expect(formatTimestamp(1_796_144_880)).toBe("2026-12-01 17:08 UTC");
});

test("decimal strings from the pair API read as grouped amounts with at most four decimals", () => {
  expect(formatDecimal("10001.000500024998750062")).toBe("10,001.0005");
  expect(formatDecimal("10000")).toBe("10,000");
  expect(formatDecimal("0.00001")).toBe("<0.0001");
  expect(compactDecimal("10001.000500024998750062")).toBe("≈10,001.0005");
  expect(compactDecimal("10000.10000000")).toBe("10,000.1");
  expect(compactDecimal("0.00001")).toBe("<0.0001");
});

test("per-token vault shares use exact amounts at a common precision", () => {
  expect(vaultShareBps("0", "0.000")).toBeNull();
  expect(vaultShareBps("0", "0.000000000000000001")).toBe(0);
  expect(vaultShareBps("1.5", "0")).toBe(10_000);
  expect(vaultShareBps("0.1", "0.30")).toBe(2_500);
  expect(vaultShareBps("1", "5")).toBe(1_667);
  expect(vaultShareBps("9".repeat(70), "9".repeat(70))).toBe(5_000);
  expect(vaultShareBps("0.000000000000000003", "0.000000000000000001")).toBe(7_500);
});
