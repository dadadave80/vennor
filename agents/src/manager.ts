import {
  type Address,
  type Artifact,
  type BlockRef,
  type DecisionRecord,
  encodePolicyHash,
  type Evidence,
  type Hash,
  type Intent,
  isAddress,
  isHash,
  isInt24,
  isUint,
  type MandateWire,
  type MarketContext,
  validateArtifact,
  validateDecisionRecord,
  validateIntentWire,
  validateMandateWire,
  validateMarketContext,
} from "@vennor/sdk";
import { configHashFor, type StrategyConfig, validateStrategyConfig } from "./config";
import { hashRecord } from "./hash";
import { inventoryTarget } from "./strategies/inventory-target";
import { recenter } from "./strategies/recenter";

export { configHashFor, validateStrategyConfig };
export type { InventoryConfig, RecenterConfig, StrategyConfig } from "./config";
export interface VaultSnapshot {
  market: MarketContext;
  vault: Address;
  curator: Address;
  policy: MandateWire;
  policyHash: Hash;
  positionEpoch: string;
  phase: "Setup" | "Active" | "Closed";
  managementPaused: boolean;
  remainingBudgetQuote: string;
  lastRebalanceAt: string;
  position: { lower: number; upper: number; liquidity: string };
  assets: { token0: string; token1: string };
  source?: Artifact;
  input?: Evidence["input"];
  execution?: Evidence["execution"];
  /** The second the hook opened trading, read on hook-referenced pairs only; absent or "0" while closed. */
  openedAt?: string;
  /** Operator-supplied outside market price (same units as `market.priceWad`) and the second it was observed.
   * Required on hook-referenced pairs, where it centres the signed band; ignored on external-oracle pairs. */
  outside?: { priceWad: string; observedAt: string };
}
export interface StrategyPlugin {
  id: StrategyConfig["strategyId"];
  version: "1";
  decide(snapshot: VaultSnapshot, config: StrategyConfig, nonce?: string): DecisionRecord;
}
export type Objective =
  | { action: "hold" | "insufficient-data"; reason: string }
  | {
    action: "propose-rebalance";
    reason: string;
    lower: number;
    upper: number;
    sellToken0: boolean;
    sellAmount: bigint;
  };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const min = (a: bigint, b: bigint) => a < b ? a : b;
function sourceOf(data: unknown): Artifact {
  const sha256 = hashRecord(data).slice(2);
  return { pathOrUri: "urn:sha256:" + sha256, sha256 };
}

function clock(block: BlockRef): string {
  // A wire decision needs a real block identity and a representable four-digit RFC3339 timestamp.
  if (
    !block || !isHash(block.hash) || !isUint(block.chainId) || !isUint(block.number) ||
    !isUint(block.timestamp, 64) || BigInt(block.timestamp) > 253402300799n
  ) throw new TypeError("Missing usable decision cutoff");
  return new Date(Number(BigInt(block.timestamp) * 1000n)).toISOString();
}

function snapshotError(s: VaultSnapshot, c: StrategyConfig): string | undefined {
  if (!validateMarketContext(s.market).ok) return "invalid-market";
  if (
    !isAddress(s.vault) || !isAddress(s.curator) || !isHash(s.policyHash) || BigInt(s.vault) === 0n ||
    BigInt(s.curator) === 0n
  ) {
    return "invalid-vault-identity";
  }
  if (!same(c.vault, s.vault) || !same(c.policyHash, s.policyHash)) {
    return "config-vault-or-policy-mismatch";
  }
  if (!validateMandateWire(s.policy).ok || !same(encodePolicyHash(s.policy), s.policyHash)) {
    return "invalid-policy";
  }
  if (
    !isUint(s.positionEpoch) || !isUint(s.remainingBudgetQuote) || !isUint(s.lastRebalanceAt, 64) ||
    !s.position || !isInt24(s.position.lower) || !isInt24(s.position.upper) ||
    !isUint(s.position.liquidity, 128) ||
    !s.assets || !isUint(s.assets.token0) || !isUint(s.assets.token1) ||
    typeof s.managementPaused !== "boolean" ||
    !["Setup", "Active", "Closed"].includes(s.phase)
  ) return "invalid-snapshot";
  if (s.phase === "Active" && (s.position.lower >= s.position.upper || s.position.liquidity === "0")) {
    return "invalid-native-position";
  }
  if (BigInt(s.remainingBudgetQuote) > BigInt(s.policy.sessionBudgetQuote)) {
    return "budget-exceeds-policy";
  }
  if (BigInt(s.lastRebalanceAt) > BigInt(s.market.block.timestamp)) return "future-management";
  if (
    s.market.oracleUpdatedAt === "0" ||
    BigInt(s.market.block.timestamp) - BigInt(s.market.oracleUpdatedAt) > BigInt(s.policy.oracleMaxAge)
  ) {
    return "stale-reference";
  }
  if (
    c.strategyId === "inventory-target" && (BigInt(c.targetBaseBps) < BigInt(s.policy.minBaseValueBps) ||
      BigInt(c.targetBaseBps) > BigInt(s.policy.maxBaseValueBps))
  ) return "target-outside-policy";
  return undefined;
}

function boundedIntent(
  s: VaultSnapshot,
  c: StrategyConfig,
  nonce: string,
  target: Extract<Objective, { action: "propose-rebalance" }>,
  center: bigint,
): Intent | string {
  const { lower, upper, sellAmount, sellToken0 } = target;
  const width = upper - lower, tick = s.market.referenceTick;
  if (
    lower < -887272 || upper > 887272 || lower % s.market.tickSpacing || upper % s.market.tickSpacing ||
    width < s.policy.minWidth || width > s.policy.maxWidth ||
    Math.abs(lower + upper - 2 * tick) > 2 * s.policy.maxCenterDeviation
  ) {
    return "requested-range-outside-policy";
  }
  const wad = 10n ** 18n, bps = 10000n, price = BigInt(s.market.priceWad);
  const buy = sellAmount * (sellToken0 ? center : wad) * (bps - BigInt(c.maxSlippageBps)) /
    ((sellToken0 ? wad : center) * bps);
  if (sellAmount && !buy) return "gross-output-rounds-to-zero";
  const value = BigInt(s.assets.token0) * price / wad + BigInt(s.assets.token1);
  const cost = min(
    min(BigInt(c.maxActionCostQuote), BigInt(s.remainingBudgetQuote)),
    value * BigInt(s.policy.maxActionCostBps) / bps,
  );
  const fee = min(cost, BigInt(c.maxExplicitFeeQuote));
  const now = BigInt(s.market.block.timestamp);
  const deadline = min(now + BigInt(c.validForSeconds), BigInt(s.policy.expiry));
  const band = BigInt(c.priceBandBps), minPrice = center * (bps - band) / bps;
  const result: Intent = {
    vault: s.vault,
    poolId: s.market.poolId,
    policyHash: s.policyHash,
    positionEpoch: s.positionEpoch,
    nonce,
    validAfter: now.toString(),
    deadline: deadline.toString(),
    lower,
    upper,
    sellToken0,
    sellAmount: sellAmount.toString(),
    minBuyAmount: buy.toString(),
    minLiquidity: c.minLiquidity,
    maxActionCostQuote: cost.toString(),
    maxExplicitFeeQuote: fee.toString(),
    minPriceWad: (minPrice || 1n).toString(),
    maxPriceWad: (center * (bps + band) / bps).toString(),
  };
  return validateIntentWire(result).ok ? result : "intent-outside-wire-bounds";
}

export function decide(snapshot: VaultSnapshot, config: unknown, nonce = "0"): DecisionRecord {
  const cutoff = snapshot?.market?.block;
  const at = clock(cutoff);
  const parsed = validateStrategyConfig(config);
  let fingerprint: Hash;
  try {
    fingerprint = parsed.ok ? parsed.value.configHash : hashRecord(config);
  } catch {
    fingerprint = hashRecord({ input: "unrepresentable-configuration" });
  }
  const sourceValid = validateArtifact(snapshot.source).ok;
  const observed = sourceValid ? snapshot.source! : sourceOf(cutoff);
  const marketValid = validateMarketContext(snapshot.market).ok;
  const blockArtifact = sourceOf(cutoff);
  const input = snapshot.input ?? "synthetic", execution = snapshot.execution ?? "none";
  const inputValid = ["synthetic", "inferred-history", "operator-supplied", "operator-authorized-agent"]
    .includes(input);
  const executionValid = [
    "none",
    "model",
    "local-canonical",
    "fork",
    "public-testnet",
    "live-authorized",
  ].includes(execution);
  const evidence: Evidence = {
    input: inputValid ? input : "synthetic",
    execution: sourceValid && executionValid ? execution : "none",
    review: "none",
    artifacts: [observed],
  };
  const record: DecisionRecord = {
    schema: "vennor.decision.v1",
    decisionId: "",
    requestId: null,
    rootRequestId: null,
    revision: 0,
    supersedesRequestId: null,
    strategyId: parsed.ok ? parsed.value.strategyId : "unknown",
    pluginVersion: parsed.ok ? parsed.value.pluginVersion : "unknown",
    configHash: fingerprint,
    recordedAt: at,
    availableAt: at,
    cutoff,
    market: marketValid ? snapshot.market : null,
    action: "insufficient-data",
    readyAt: null,
    maxMatchWaitMs: null,
    intent: null,
    operatorAuthorization: parsed.ok ? parsed.value.authority : null,
    fieldProvenance: {
      cutoff: { basis: "observed", availableAt: at, artifact: blockArtifact },
      snapshot: {
        basis: !sourceValid
          ? "unknown"
          : input === "synthetic"
          ? "synthetic"
          : input === "inferred-history"
          ? "inferred"
          : "observed",
        availableAt: sourceValid ? at : null,
        artifact: sourceValid ? observed : null,
      },
    },
    reasons: [],
    evidence,
  };
  function finish(action: DecisionRecord["action"], reason: string) {
    record.action = action;
    record.reasons = [reason];
    record.decisionId = hashRecord({ ...record, decisionId: null });
    const checked = validateDecisionRecord(record);
    if (!checked.ok) {
      throw new TypeError("Invalid generated decision: " + JSON.stringify(checked.errors));
    }
    return structuredClone(record);
  }
  if (!parsed.ok) return finish("insufficient-data", parsed.errors[0].code);
  const c = parsed.value;
  record.fieldProvenance.configuration = { basis: "observed", availableAt: at, artifact: sourceOf(c) };
  if (!sourceValid) return finish("insufficient-data", "missing-snapshot-provenance");
  if (!inputValid || !executionValid) return finish("insufficient-data", "invalid-evidence-label");
  const issue = snapshotError(snapshot, c);
  if (issue) return finish("insufficient-data", issue);
  if (!isUint(nonce)) return finish("insufficient-data", "invalid-nonce");
  const now = BigInt(cutoff.timestamp);
  if (snapshot.phase !== "Active") return finish("hold", "inactive-vault");
  if (snapshot.managementPaused) return finish("hold", "management-paused");
  if (now >= BigInt(snapshot.policy.expiry)) return finish("hold", "management-expired");
  if (now < BigInt(snapshot.lastRebalanceAt) + BigInt(snapshot.policy.minRebalanceInterval)) {
    return finish("hold", "cooldown");
  }
  const objective = c.strategyId === "recenter" ? recenter(snapshot, c) : inventoryTarget(snapshot, c);
  if (objective.action !== "propose-rebalance") return finish(objective.action, objective.reason);
  // On a hook-referenced pair the hook's price can be frozen at creation or pushed, so the signed band and the
  // minimum output are the only ties to the market (spec 3.5, 5.1): sign only once trading is open, around the
  // operator's outside price. A band that then excludes the pool's price only makes the settlement revert.
  const hooked = same(snapshot.market.oracle, snapshot.market.hook);
  let center = BigInt(snapshot.market.priceWad);
  if (hooked) {
    const opened = snapshot.openedAt ?? "0";
    if (!isUint(opened, 48) || opened === "0") return finish("hold", "pool-not-open");
    const outside = snapshot.outside;
    if (!outside) return finish("hold", "outside-price-missing");
    if (!isUint(outside.priceWad) || outside.priceWad === "0" || !isUint(outside.observedAt, 64)) {
      return finish("insufficient-data", "invalid-outside-price");
    }
    if (c.outsidePriceMaxAge === undefined) return finish("hold", "outside-price-max-age-missing");
    const observedAt = BigInt(outside.observedAt);
    if (observedAt > now) return finish("hold", "outside-price-after-cutoff");
    if (now - observedAt > BigInt(c.outsidePriceMaxAge)) return finish("hold", "outside-price-stale");
    record.fieldProvenance.outsidePrice = {
      basis: "operator-confirmed",
      availableAt: new Date(Number(observedAt * 1000n)).toISOString(),
      artifact: sourceOf(outside),
    };
    center = BigInt(outside.priceWad);
  }
  const intent = boundedIntent(snapshot, c, nonce, objective, center);
  if (typeof intent === "string") return finish("insufficient-data", intent);
  const reference = BigInt(snapshot.market.priceWad);
  if (hooked && (reference < BigInt(intent.minPriceWad) || reference > BigInt(intent.maxPriceWad))) {
    return finish("hold", "reference-outside-band");
  }
  record.intent = intent;
  record.readyAt = at;
  record.maxMatchWaitMs = min(BigInt(c.maxMatchWaitMs), (BigInt(intent.deadline) - now) * 1000n - 1n)
    .toString();
  // Refreshing a nonce or cutoff for the same objective must not inflate economic request counts.
  record.rootRequestId = hashRecord({
    vault: snapshot.vault,
    chainId: cutoff.chainId,
    clearinghouse: snapshot.market.clearinghouse,
    poolId: snapshot.market.poolId,
    strategyId: c.strategyId,
    policyHash: snapshot.policyHash,
    epoch: snapshot.positionEpoch,
    lower: intent.lower,
    upper: intent.upper,
    sellToken0: intent.sellToken0,
    sellAmount: intent.sellAmount,
  });
  record.requestId = hashRecord({ rootRequestId: record.rootRequestId, intent });
  return finish("propose-rebalance", objective.reason);
}

function plugin(id: StrategyConfig["strategyId"]): StrategyPlugin {
  return {
    id,
    version: "1",
    decide: (snapshot, config, nonce) => decide(snapshot, config?.strategyId === id ? config : null, nonce),
  };
}
export const recenterPlugin = plugin("recenter");
export const inventoryTargetPlugin = plugin("inventory-target");
