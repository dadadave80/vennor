import { expect, test } from "bun:test";
import { assessIndependent } from "../lib/independent";
import type { CostLine, LegComparison } from "@vennor/sdk";
const initial = "12".repeat(32), next = "34".repeat(32), objective = "56".repeat(32);
const artifact = { pathOrUri: "fixture://test-artifact", sha256: initial };
const iso = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
function example() {
  const costs: CostLine[] = (["network", "solver", "delay", "other"] as const).map((kind) => ({
    kind,
    amountQuote: { numerator: "0", denominator: "1" },
    payer: "operator",
    representation: "additional",
    basis: "modelled",
    scope: kind,
    artifact,
  }));
  const leg: LegComparison = {
    requestId: "a",
    vault: "0x1111111111111111111111111111111111111111",
    baseline: "single-rfq",
    initialState: artifact,
    alternativeInputs: artifact,
    alternativeOrder: ["a"],
    evaluationAt: iso(20),
    markQuoteWad: "2000000000",
    matchedInput: "10",
    residualInput: "2",
    assetsAfterVennor: { token0: "0", token1: "99" },
    assetsAfterAlternative: { token0: "0", token1: "100" },
    vennorCosts: structuredClone(costs),
    alternativeCosts: structuredClone(costs),
    gasScope: "transaction",
    gasAllocationRule: "each operator pays their own transaction",
    elapsedWaitMs: "100",
    netGainQuote: { numerator: "-1", denominator: "1" },
    missingComponents: [],
    operatorLimitsPassed: true,
    evidence: { execution: "model", input: "synthetic", review: "none", artifacts: [artifact] },
  };
  const branch = (t: number) => ({
    startState: initial,
    startAt: iso(0),
    steps: [{
      requestId: "a",
      objectiveDigest: objective,
      readyAt: iso(t),
      decidedAt: iso(t + 1),
      executedAt: iso(t + 2),
      quoteAvailableAt: iso(t),
      beforeState: initial,
      afterState: next,
    }],
    liquidityHistory: artifact,
    feeOwnershipHistory: artifact,
    opportunitySet: artifact,
  });
  return { leg, selectedBranch: branch(1), alternativeBranch: branch(5) };
}
test("different execution times can yield a signed loss after common-state and portfolio reconciliation", () => {
  const r = example();
  expect(assessIndependent(r).netGainQuote).toEqual({ numerator: "-1", denominator: "1" });
  r.leg.vennorCosts[0].amountQuote = { numerator: "3", denominator: "2" };
  r.leg.netGainQuote = { numerator: "-5", denominator: "2" };
  expect(assessIndependent(r).netGainQuote).toEqual(r.leg.netGainQuote);
  r.leg.vennorCosts[0].representation = "embedded-in-assets";
  r.leg.netGainQuote = { numerator: "-1", denominator: "1" };
  expect(assessIndependent(r).netGainQuote).toEqual(r.leg.netGainQuote);
  r.leg.vennorCosts[0].representation = "additional";
  r.leg.vennorCosts[0].payer = "sponsor";
  expect(assessIndependent(r).netGainQuote).toEqual(r.leg.netGainQuote);
});
test("unlinked branches, future information, partial costs and missing native histories preserve raw evidence and suppress gain", () => {
  for (
    const mutate of [
      (r: ReturnType<typeof example>) => {
        r.alternativeBranch.startState = next;
      },
      (r: ReturnType<typeof example>) => {
        r.alternativeBranch.steps[0].quoteAvailableAt = iso(12);
      },
      (r: ReturnType<typeof example>) => {
        r.selectedBranch.steps[0].beforeState = next;
      },
      (r: ReturnType<typeof example>) => {
        r.selectedBranch.steps[0].objectiveDigest = next;
      },
      (r: ReturnType<typeof example>) => {
        r.leg.alternativeOrder = ["other"];
      },
      (r: ReturnType<typeof example>) => {
        r.leg.vennorCosts.pop();
      },
      (r: ReturnType<typeof example>) => {
        r.leg.netGainQuote = { numerator: "100", denominator: "1" };
      },
      (r: ReturnType<typeof example>) => {
        r.selectedBranch.feeOwnershipHistory.sha256 = "unverified";
      },
    ]
  ) {
    const r = structuredClone(example());
    mutate(r);
    const result = assessIndependent(r);
    expect(result.netGainQuote).toBeNull();
    expect(result.missing.length).toBeGreaterThan(0);
  }
});
