import { formatUnits, parseUnits } from "viem";

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const trimmed = (whole: bigint, fraction: string) => {
  const kept = fraction.replace(/0+$/, "");
  return group(whole.toString()) + (kept ? "." + kept : "");
};

export function fullAmount(atoms: bigint, decimals: number) {
  const negative = atoms < 0n;
  const [whole, fraction = ""] = formatUnits(negative ? -atoms : atoms, decimals).split(".");
  return (negative ? "-" : "") + trimmed(BigInt(whole!), fraction);
}

export function formatAmount(atoms: bigint, decimals: number, places = 6) {
  const negative = atoms < 0n;
  const magnitude = negative ? -atoms : atoms;
  const unit = 10n ** BigInt(decimals);
  const scale = 10n ** BigInt(Math.max(decimals - places, 0));
  const rounded = magnitude - (magnitude % scale);
  if (rounded === 0n) return magnitude === 0n ? "0" : (negative ? "-" : "") + "<0." + "0".repeat(Math.max(places - 1, 0)) + "1";
  const fraction = (rounded % unit).toString().padStart(decimals, "0");
  return (negative ? "-" : "") + trimmed(rounded / unit, fraction);
}

/** Formats a decimal string (as formatUnits returns) with grouping and at most `places` decimals, rounding down. */
export function formatDecimal(value: string, places = 4) {
  const fraction = value.split(".")[1] ?? "";
  return formatAmount(parseUnits(value, fraction.length), fraction.length, places);
}

/** Mark nonzero discarded digits while keeping the tiny-balance bound explicit. */
export function compactDecimal(value: string) {
  const label = formatDecimal(value);
  return !label.startsWith("<") && /[1-9]/.test((value.split(".")[1] ?? "").slice(4)) ? "≈" + label : label;
}

export function formatFee(wei: bigint) {
  if (wei === 0n) return "0 ETH";
  const digits = wei.toString();
  const cut = Math.max(digits.length - 6, 0);
  const kept = BigInt(digits.slice(0, digits.length - cut)) * 10n ** BigInt(cut);
  return fullAmount(kept, 18) + " ETH";
}

export function formatBps(bps: number | bigint) {
  const n = BigInt(bps);
  return trimmed(n / 100n, (n % 100n).toString().padStart(2, "0")) + "%";
}

export function formatTimestamp(unix: number | bigint) {
  return new Date(Number(unix) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** Compare two decimal amounts of the same token without converting token quantities to floats. */
export function vaultShareBps(first: string, second: string) {
  const precision = Math.max(first.split(".")[1]?.length ?? 0, second.split(".")[1]?.length ?? 0);
  const a = parseUnits(first, precision), b = parseUnits(second, precision);
  return a + b === 0n ? null : Number((a * 10000n + (a + b) / 2n) / (a + b));
}
