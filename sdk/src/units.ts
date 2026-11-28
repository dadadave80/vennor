import type { Rational } from "./types";

const UINT256_LIMIT = 1n << 256n;

/** Token1 atoms per token0 atom scaled by 1e18. A signed price limit must be exactly representable. */
export function humanPriceToAtomicWad(price: Rational, decimals0: number, decimals1: number): bigint {
  for (const decimals of [decimals0, decimals1]) {
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
      throw new RangeError("Invalid token decimals");
    }
  }
  if (
    typeof price.numerator !== "string" || typeof price.denominator !== "string" ||
    !/^[1-9][0-9]*$/.test(price.numerator) || !/^[1-9][0-9]*$/.test(price.denominator)
  ) {
    throw new RangeError("Expected a canonical positive rational");
  }
  const numerator = BigInt(price.numerator) * 10n ** BigInt(decimals1 + 18);
  const denominator = BigInt(price.denominator) * 10n ** BigInt(decimals0);
  if (numerator % denominator !== 0n) throw new RangeError("Price has fractional atomic WAD precision");
  const wad = numerator / denominator;
  if (wad <= 0n || wad >= UINT256_LIMIT) throw new RangeError("Price outside positive uint256 range");
  return wad;
}

/** Signed vault inventory changes for the trade, before installing the replacement LP position. */
export function settlementAmounts(
  sellToken0: boolean,
  sellAmount: bigint,
  buyAmountGross: bigint,
  explicitFeeQuote: bigint,
) {
  if (typeof sellToken0 !== "boolean") throw new TypeError("Expected trade direction");
  for (const n of [sellAmount, buyAmountGross, explicitFeeQuote]) {
    if (typeof n !== "bigint" || n < 0n || n >= UINT256_LIMIT) throw new RangeError("Expected uint256 atoms");
  }
  return {
    buyAmountGross,
    explicitFeeQuote,
    delta0: sellToken0 ? -sellAmount : buyAmountGross,
    delta1: (sellToken0 ? buyAmountGross : -sellAmount) - explicitFeeQuote,
  };
}
