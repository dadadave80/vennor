import { type Address, encodePolicyHash, type MandateWire } from "@vennor/sdk";
import { configHashFor, type InventoryConfig, type RecenterConfig, type VaultSnapshot } from "../src/manager";
import { hashRecord } from "../src/hash";

const addr = (n: number): Address => ("0x" + n.toString(16).padStart(40, "0")) as Address;
export function managerFixture(
  id?: "inventory-target",
): { snapshot: VaultSnapshot; config: InventoryConfig };
export function managerFixture(id: "recenter"): { snapshot: VaultSnapshot; config: RecenterConfig };
export function managerFixture(id: "inventory-target" | "recenter" = "inventory-target") {
  const now = 1800000000n;
  const policy: MandateWire = {
    initialLower: -201300,
    initialUpper: -199500,
    minWidth: 120,
    maxWidth: 3600,
    maxCenterDeviation: 1200,
    maxSpotDeviation: 600,
    minRebalanceInterval: "60",
    oracleMaxAge: "3600",
    depositClose: String(now - 100n),
    expiry: String(now + 86400n),
    maxIdleBps: "2000",
    minBaseValueBps: "1500",
    maxBaseValueBps: "8500",
    maxActionCostBps: "100",
    sessionBudgetQuote: "1000000000",
    roundingToleranceQuote: "10",
  };
  const snapshot: VaultSnapshot = {
    market: {
      block: { chainId: "31337", number: "10", hash: hashRecord("test block"), timestamp: String(now) },
      poolId: "0x661275d05997a01f973a8036994a49de65fad2f6d13cfa6ae62a8623c04f5731",
      clearinghouse: addr(3),
      currency0: { address: addr(1), decimals: 18 },
      currency1: { address: addr(2), decimals: 6 },
      staticFee: 3000,
      tickSpacing: 60,
      hook: addr(0x2a00),
      oracle: addr(4),
      priceWad: "2000000000",
      referenceTick: -200312,
      oracleUpdatedAt: String(now),
      domainName: "VennorClearinghouse",
      domainVersion: "1",
    },
    vault: addr(5),
    curator: addr(6),
    policy,
    policyHash: encodePolicyHash(policy),
    positionEpoch: "1",
    phase: "Active",
    remainingBudgetQuote: policy.sessionBudgetQuote,
    lastRebalanceAt: String(now - 61n),
    managementPaused: false,
    position: { lower: policy.initialLower, upper: policy.initialUpper, liquidity: "10000000000000" },
    assets: { token0: "20000000000000000000", token1: "40000000000" },
    input: "operator-authorized-agent",
    execution: "local-canonical",
  };
  snapshot.source = {
    pathOrUri: "fixture://local/manager/vault-observation",
    sha256: hashRecord(snapshot).slice(2),
  };
  const common = {
    vault: snapshot.vault,
    policyHash: snapshot.policyHash,
    pluginVersion: "1" as const,
    maxMatchWaitMs: "10000",
    validForSeconds: "600",
    maxActionCostQuote: "10000000",
    maxExplicitFeeQuote: "10000",
    minLiquidity: "1",
    maxSlippageBps: "20",
    priceBandBps: "0",
    authority: {
      pathOrUri: "fixture://local/manager/test-authority",
      sha256: hashRecord("fixture-only approval artifact").slice(2),
    },
  };
  if (id === "recenter") {
    const body = { ...common, strategyId: id, widthTicks: 1200, triggerTicks: 60 };
    return { snapshot, config: { ...body, configHash: configHashFor(body) } };
  }
  const body = {
    ...common,
    strategyId: id,
    targetBaseBps: "4500",
    toleranceBps: "100",
    maxSellToken0: "1000000000000000000",
    maxSellToken1: "2000000000",
  };
  return { snapshot, config: { ...body, configHash: configHashFor(body) } };
}
