import { expect, test } from "bun:test";
import { validateDecisionRecord } from "@vennor/sdk";
import { configHashFor, decide, validateStrategyConfig } from "../src/manager";
import { managerFixture } from "./fixtures";

test("the same authorized inventory objective reproduces an exact bounded request", () => {
  const { snapshot, config } = managerFixture();
  const decision = decide(snapshot, config, "7");
  expect(decision).toEqual(decide(snapshot, config, "7"));
  expect(validateDecisionRecord(decision).ok).toBe(true);
  expect(decision.action).toBe("propose-rebalance");
  expect(decision.intent!.nonce).toBe("7");
  expect(decision.intent!.sellToken0).toBe(true);
  expect(decision.intent!.sellAmount).toBe(config.maxSellToken0);
  expect(decision.intent!.minBuyAmount).toBe("1996000000");
  const changedNonce = decide(snapshot, config, "8");
  expect(changedNonce.rootRequestId).toBe(decision.rootRequestId);
  expect(changedNonce.requestId).not.toBe(decision.requestId);
});

test("a recenter request moves its own range with zero inventory trade", () => {
  const { snapshot, config } = managerFixture("recenter");
  const request = decide(snapshot, config);
  expect(request.action).toBe("propose-rebalance");
  expect(request.intent!.sellAmount).toBe("0");
  expect(request.intent!.minBuyAmount).toBe("0");
  expect(Math.abs(request.intent!.lower % snapshot.market.tickSpacing)).toBe(0);
  const centered = {
    ...snapshot,
    position: { ...snapshot.position, lower: request.intent!.lower, upper: request.intent!.upper },
  };
  const hold = decide(centered, config);
  expect(hold.action).toBe("hold");
  expect(hold.intent).toBe(null);
});

test("unknown, partial, expired and misbound inputs never create a tradable intent", () => {
  const { snapshot, config } = managerFixture();
  for (
    const c of [
      null,
      {},
      { ...config, unknown: "sign" },
      { ...config, maxSlippageBps: "10001" },
      { ...config, authority: null },
      { ...config, maxSellToken0: "1" },
      { ...config, policyHash: "0x" + "f".repeat(64) },
    ]
  ) {
    const refused = decide(snapshot, c);
    expect(refused.action).toBe("insufficient-data");
    expect(refused.intent).toBe(null);
    expect(validateDecisionRecord(refused).ok).toBe(true);
  }
  for (
    const s of [{ ...snapshot, source: undefined }, { ...snapshot, managementPaused: true }, {
      ...snapshot,
      market: { ...snapshot.market, oracleUpdatedAt: "1" },
    }, { ...snapshot, lastRebalanceAt: snapshot.market.block.timestamp }]
  ) {
    expect(decide(s, config).intent).toBe(null);
  }
});

test("holds within its inventory target and clips contrary imbalances independently", () => {
  const { snapshot, config } = managerFixture();
  const stable = { ...config, targetBaseBps: "5000" };
  stable.configHash = configHashFor(stable);
  expect(decide(snapshot, stable).action).toBe("hold");
  const underweight = { ...snapshot, assets: { token0: "1000000000000000000", token1: "40000000000" } };
  const decision = decide(underweight, config);
  expect(decision.intent!.sellToken0).toBe(false);
  expect(decision.intent!.sellAmount).toBe(config.maxSellToken1);
  expect(decision.intent!.minBuyAmount).toBe("998000000000000000");
  expect(validateStrategyConfig({ ...config, pluginVersion: "unapproved" }).ok).toBe(false);
});

test("bounds a late proposal by remaining time and immutable cost constraints", () => {
  const { snapshot, config } = managerFixture();
  snapshot.remainingBudgetQuote = "13";
  const time = BigInt(snapshot.policy.expiry) - 1n;
  snapshot.market.block.timestamp = String(time);
  snapshot.market.oracleUpdatedAt = String(time);
  const decision = decide(snapshot, config);
  expect(decision.intent?.deadline).toBe(snapshot.policy.expiry);
  expect(decision.intent?.maxActionCostQuote).toBe("13");
  expect(decision.intent?.maxExplicitFeeQuote).toBe("13");
  expect(decision.maxMatchWaitMs).toBe("999");
  snapshot.market.block.timestamp = snapshot.policy.expiry;
  expect(decide(snapshot, config).action).toBe("hold");
  expect(decision.market!.block.timestamp).toBe(String(time));
});

test("refreshing the same objective retains its economic root across block cutoffs", () => {
  const { snapshot, config } = managerFixture();
  const first = decide(snapshot, config, "4");
  snapshot.market.block.number = "11";
  snapshot.market.block.hash = ("0x" + "f".repeat(64)) as `0x${string}`;
  snapshot.market.block.timestamp = String(BigInt(snapshot.market.block.timestamp) + 1n);
  const refresh = decide(snapshot, config, "5");
  expect(first.rootRequestId).toBe(refresh.rootRequestId);
  expect(first.requestId).not.toBe(refresh.requestId);
  expect(decide(snapshot, config, "-1").action).toBe("insufficient-data");
});
