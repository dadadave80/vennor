import { formatBps, formatTimestamp, fullAmount } from "./format";

/** Labels for the curator's flow intent and the vault mandate (strategyVaultAbi `mandate`). */
export const policyLabels = {
  sellAmount: "Sell quantity",
  minBuyAmount: "Minimum gross output",
  minLiquidity: "Minimum resulting liquidity",
  maxActionCostQuote: "Maximum action cost",
  maxExplicitFeeQuote: "Maximum solver fee",
  minPriceWad: "Minimum reference price",
  maxPriceWad: "Maximum reference price",
  validAfter: "Valid from",
  deadline: "Expires",
  nonce: "Instruction nonce",
  initialLower: "Initial lower tick",
  initialUpper: "Initial upper tick",
  minWidth: "Minimum range width",
  maxWidth: "Maximum range width",
  maxCenterDeviation: "Maximum range midpoint distance from reference",
  maxSpotDeviation: "Maximum pool price distance from reference",
  minRebalanceInterval: "Minimum time between rebalances",
  oracleMaxAge: "Maximum reference price age",
  depositClose: "Deposits close",
  expiry: "Management expires",
  maxIdleBps: "Maximum idle share of value",
  minBaseValueBps: "Minimum base-token share of value",
  maxBaseValueBps: "Maximum base-token share of value",
  maxActionCostBps: "Maximum cost per rebalance, as a share of value",
  sessionBudgetQuote: "Lifetime management cost budget",
  roundingToleranceQuote: "Rounding tolerance",
} as const;
export type PolicyKey = keyof typeof policyLabels;

/** Never returns a placeholder such as "Token 0" or "token1". */
export function tokenLabel(symbols: readonly (string | undefined)[], i: 0 | 1) {
  return symbols[i]?.trim() || (i === 0 ? "the first token" : "the second token");
}

function formatDuration(seconds: bigint) {
  if (seconds > 0n && seconds % 86400n === 0n) return `${seconds / 86400n} day${seconds === 86400n ? "" : "s"}`;
  if (seconds > 0n && seconds % 3600n === 0n) return `${seconds / 3600n} h`;
  if (seconds > 0n && seconds % 60n === 0n) return `${seconds / 60n} min`;
  return `${seconds} s`;
}

const ticks = new Set<PolicyKey>(["minWidth", "maxWidth", "maxCenterDeviation", "maxSpotDeviation"]);
const quoteAmounts = new Set<PolicyKey>(["maxActionCostQuote", "maxExplicitFeeQuote", "sessionBudgetQuote", "roundingToleranceQuote"]);

export function formatPolicyValue(
  key: PolicyKey,
  value: bigint | number | string,
  decimals: readonly [number, number],
  symbols: readonly (string | undefined)[],
  sellToken0 = true,
) {
  const n = BigInt(value);
  if (key === "validAfter" || key === "deadline") return n === 0n ? "No limit" : formatTimestamp(n);
  if (key === "depositClose" || key === "expiry") return formatTimestamp(n);
  if (key === "minRebalanceInterval" || key === "oracleMaxAge") return formatDuration(n);
  if (key.endsWith("Bps")) return formatBps(n);
  if (key === "initialLower" || key === "initialUpper") return `tick ${n}`;
  if (ticks.has(key)) return `${n} tick${n === 1n || n === -1n ? "" : "s"}`;
  if (key === "minPriceWad" || key === "maxPriceWad") return fullAmount(n, 18);
  if (quoteAmounts.has(key)) return `${fullAmount(n, decimals[1])} ${tokenLabel(symbols, 1)}`;
  if (key === "sellAmount" || key === "minBuyAmount") {
    const side = (key === "sellAmount") === sellToken0 ? 0 : 1;
    return `${fullAmount(n, decimals[side])} ${tokenLabel(symbols, side)}`;
  }
  return n.toString();
}
