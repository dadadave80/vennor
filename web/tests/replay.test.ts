import { expect, test } from "bun:test";
import benchmark from "../public/evidence.json";
import { parseEvidence } from "../lib/evidence";
import { buildReplay, replayFlow, chargeDisplay } from "../lib/replay";

test("the opposing replay preserves both assets, exact vault charges and gas scope", () => {
  const replay = buildReplay(benchmark)!;
  expect(replay.runId).toBe(benchmark.runId);
  const { enabled, disabled, externalReduction, gasDelta } = replay.opposing;
  expect(enabled.vaults[0]).toMatchObject({
    sellAsset: "WETH", sold: "1", matchedSell: "0.8", matchedBuy: "1,600",
    residualSell: "0.2", chargedUsdc: "1.200001", matchedShare: 0.8,
  });
  expect(enabled.vaults[1]).toMatchObject({
    sellAsset: "USDC", sold: "1,600", matchedBuy: "0.8", chargedUsdc: "0.000001", matchedShare: 1,
  });
  expect(enabled.vaults[0].sizeShare).toBeCloseTo(1 / 1.8, 6);
  expect(enabled.vaults[1].sizeShare).toBeCloseTo(0.8 / 1.8, 6);
  expect([enabled.externalWeth, disabled.externalWeth, externalReduction]).toEqual(["0.2", "1.8", "88.9%"]);
  expect(enabled.callGas).toBe(benchmark.scenarios.find(s => s.id === enabled.id)!.gasUsed.toLocaleString("en-US"));
  expect(Number(gasDelta.replaceAll(",", ""))).toBe(Number(enabled.callGas.replaceAll(",", "")) - Number(disabled.callGas.replaceAll(",", "")));
  expect(replay.sameDirection.enabled.vaults.map(v => [v.sellAsset, v.matchedShare])).toEqual([["WETH", 0], ["WETH", 0]]);
  expect(replay.sameDirection.externalReduction).toBe("0%");
});

test("missing, inconsistent, or economically different recordings cannot drive the exhibit", () => {
  const first = benchmark.scenarios.find(s => s.id === "crossed")!;
  for (const patch of [
    { grossRequestedBase0: "1" },
    { externalBaseEquivalent0: "1" },
    { soldA: "0" },
    { chargedCostQuote: undefined, vaults: first.vaults.map(v => ({ ...v, chargedCostQuote: undefined })) },
    { objectiveDigests: [...first.objectiveDigests].reverse() },
    { gasScope: "transaction-receipt" },
    { gasUsed: null },
  ]) {
    expect(buildReplay({ ...benchmark, scenarios: benchmark.scenarios.map(s => s.id === first.id ? { ...s, ...patch } : s) })).toBeNull();
  }
  expect(buildReplay({ ...benchmark, scenarios: [] })).toBeNull();
});

test("the public replay reconciles the recorded sale, total proceeds, signed floor and installed range", () => {
  const flow = buildReplay(benchmark)?.flow;
  expect(flow).toMatchObject({
    requested: "1", publicSaleDisplay: "≈ 0.24925", flowBuy: "500", residualSaleDisplay: "≈ 0.75075",
    residualBuy: "1,496.9955", received: "1,996.9955", signedMinimum: "1,990",
    rangeBefore: [-201540, -199140], rangeAfter: [-201660, -199260],
  });
  expect(flow?.publicShare).toBeCloseTo(.24925, 6);
  const parsed = parseEvidence(benchmark).scenarios.find(s => s.id === "flow-then-settle")!;
  expect(replayFlow({ ...parsed, success: false })).toBeNull();
  expect(replayFlow({ ...parsed, flowIntentDigest: "0x" + "3".repeat(64) })?.signedMinimum).toBeUndefined();
  const fill = parsed.fills![0];
  expect(replayFlow({ ...parsed, fills: [{ ...fill, matchedBuy: "1" }] })).toBeNull();
});

test("a flow scenario replays at its requested size, and a sold amount that already includes the flow is rejected", () => {
  // Unit-test input: the recorded standalone leg with a synthetic flow fill of 0.4 WETH, added to the
  // five recorded scenarios so the case holds before and after a run publishes its own flow scenario.
  const five = { ...benchmark, scenarios: benchmark.scenarios.filter(s => s.id !== "flow-then-settle") };
  const standalone = five.scenarios.find(s => s.id === "standalone")!;
  const flowSell = 400000000000000000n, sold = BigInt(standalone.soldA) - flowSell;
  const flow = {
    ...standalone, id: "flow-then-settle", soldA: String(sold), residualSellA: String(sold - BigInt(standalone.matchedSellA)),
    flowSellA: String(flowSell), flowBuyA: "800000000", flowLossAQuote: "0",
    flowId: "0x" + "1".repeat(64), flowIntentDigest: "0x" + "2".repeat(64),
  };
  const withFlow = { ...five, scenarios: [...five.scenarios, flow] };
  const replay = buildReplay(withFlow)!;
  expect(replay.flow).toMatchObject({
    sellAsset: "WETH", requested: "1", flowSell: "0.4", flowBuy: "800", sold: "0.6", flowIntentDigest: flow.flowIntentDigest,
  });
  expect(replay.opposing).toEqual(buildReplay(five)!.opposing);
  expect(buildReplay(five)).not.toHaveProperty("flow");

  const included = { ...flow, soldA: standalone.soldA, residualSellA: String(BigInt(flow.residualSellA) + flowSell) };
  expect(buildReplay({ ...five, scenarios: [...five.scenarios, included] })).toBeNull();
  const parsed = parseEvidence(withFlow).scenarios.find(s => s.id === "flow-then-settle")!;
  const fill = parsed.fills![0];
  expect(replayFlow(parsed)?.requested).toBe("1");
  expect(replayFlow({ ...parsed, fills: [{
    ...fill, sold: String(BigInt(fill.sold) + flowSell), residualSell: String(BigInt(fill.residualSell) + flowSell),
  }] })).toBeNull();
});

test("charges display to the cent, with a sub-cent charge shown as <0.01", () => {
  expect(chargeDisplay("1.200001")).toBe("1.20");
  expect(chargeDisplay("0.000001")).toBe("<0.01");
  expect(chargeDisplay("0")).toBe("0.00");
  expect(chargeDisplay("1,234.567")).toBe("1,234.57");
});
