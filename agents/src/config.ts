import {
  type Address,
  type Artifact,
  type Hash,
  isAddress,
  isHash,
  isInt24,
  isUint,
  validateArtifact,
  type ValidationResult,
} from "@vennor/sdk";
import { hashRecord } from "./hash";

/** Quote caps are token1 atoms; 10,000 BPS is 100%. minLiquidity is native v4 liquidity units. */
interface CommonConfig {
  pluginVersion: "1";
  vault: Address;
  policyHash: Hash;
  configHash: Hash;
  authority: Artifact;
  maxMatchWaitMs: string;
  validForSeconds: string;
  maxActionCostQuote: string;
  maxExplicitFeeQuote: string;
  minLiquidity: string;
  maxSlippageBps: string;
  priceBandBps: string;
  /** Seconds an operator-supplied outside price stays usable; needed to sign on a hook-referenced pair. */
  outsidePriceMaxAge?: string;
}
/** Width is edge-to-edge; trigger is the absolute tick distance from the current center. */
export interface RecenterConfig extends CommonConfig {
  strategyId: "recenter";
  widthTicks: number;
  triggerTicks: number;
}
/** Target and tolerance are shares of marked portfolio value. Sell caps are atoms of their named token. */
export interface InventoryConfig extends CommonConfig {
  strategyId: "inventory-target";
  targetBaseBps: string;
  toleranceBps: string;
  maxSellToken0: string;
  maxSellToken1: string;
}
export type StrategyConfig = RecenterConfig | InventoryConfig;

export function configHashFor(config: object): Hash {
  const { configHash: _, ...body } = config as Record<string, unknown>;
  return hashRecord(body);
}

export function validateStrategyConfig(input: unknown): ValidationResult<StrategyConfig> {
  const reject = (code: string, path: string): ValidationResult<StrategyConfig> => ({
    ok: false,
    errors: [{ code, path }],
  });
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return reject("expected-config", "$");
  }
  try {
    hashRecord(input);
  } catch {
    return reject("expected-json", "$");
  }
  const c = input as Record<string, unknown>;
  const base = [
    "strategyId",
    "pluginVersion",
    "vault",
    "policyHash",
    "configHash",
    "authority",
    "maxMatchWaitMs",
    "validForSeconds",
    "maxActionCostQuote",
    "maxExplicitFeeQuote",
    "minLiquidity",
    "maxSlippageBps",
    "priceBandBps",
  ];
  if (c.strategyId !== "recenter" && c.strategyId !== "inventory-target") {
    return reject("unknown-strategy", "strategyId");
  }
  const keys = base.concat(
    c.strategyId === "recenter"
      ? ["widthTicks", "triggerTicks"]
      : ["targetBaseBps", "toleranceBps", "maxSellToken0", "maxSellToken1"],
  );
  for (const key of Object.keys(c)) {
    if (!keys.includes(key) && key !== "outsidePriceMaxAge") return reject("unknown-field", key);
  }
  for (const key of keys) if (!Object.hasOwn(c, key)) return reject("missing-field", key);
  if (c.pluginVersion !== "1") return reject("unknown-version", "pluginVersion");
  if (!isAddress(c.vault) || BigInt(c.vault) === 0n) return reject("invalid-vault", "vault");
  if (!isHash(c.policyHash)) return reject("invalid-policy-hash", "policyHash");
  if (!validateArtifact(c.authority).ok) return reject("missing-authority", "authority");
  for (
    const key of [
      "maxActionCostQuote",
      "maxExplicitFeeQuote",
      "minLiquidity",
      "maxMatchWaitMs",
      "validForSeconds",
    ] as const
  ) {
    const bits = {
      maxActionCostQuote: 256,
      maxExplicitFeeQuote: 256,
      minLiquidity: 128,
      maxMatchWaitMs: 64,
      validForSeconds: 64,
    }[key];
    if (!isUint(c[key], bits)) return reject("invalid-cap", key);
  }
  if (Object.hasOwn(c, "outsidePriceMaxAge") && !isUint(c.outsidePriceMaxAge, 64)) {
    return reject("invalid-cap", "outsidePriceMaxAge");
  }
  if (c.minLiquidity === "0" || c.validForSeconds === "0") {
    return reject("zero-bound", c.minLiquidity === "0" ? "minLiquidity" : "validForSeconds");
  }
  const value = c as unknown as StrategyConfig;
  if (BigInt(value.maxExplicitFeeQuote) > BigInt(value.maxActionCostQuote)) {
    return reject("fee-exceeds-cost", "maxExplicitFeeQuote");
  }
  if (BigInt(value.maxMatchWaitMs) >= BigInt(value.validForSeconds) * 1000n) {
    return reject("wait-exhausts-validity", "maxMatchWaitMs");
  }
  for (const key of ["maxSlippageBps", "priceBandBps"] as const) {
    if (!isUint(c[key], 16) || BigInt(value[key]) >= 10000n) return reject("invalid-bps", key);
  }
  if (value.strategyId === "recenter") {
    for (const key of ["widthTicks", "triggerTicks"] as const) {
      if (!isInt24(value[key]) || value[key] <= 0) return reject("invalid-ticks", key);
    }
  } else {
    for (const key of ["targetBaseBps", "toleranceBps"] as const) {
      if (!isUint(value[key], 16) || BigInt(value[key]) > 10000n) return reject("invalid-bps", key);
    }
    for (const key of ["maxSellToken0", "maxSellToken1"] as const) {
      if (!isUint(value[key])) return reject("invalid-cap", key);
    }
  }
  if (!isHash(value.configHash) || value.configHash.toLowerCase() !== configHashFor(value)) {
    return reject("config-hash-mismatch", "configHash");
  }
  return { ok: true, value };
}
