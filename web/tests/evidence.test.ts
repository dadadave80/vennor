import { describe, expect, test } from "bun:test";
import { compareRuns, formatAmount, gasLabel, parseEvidence, type Scenario } from "../lib/evidence";

// Unit-test inputs only: these are not bundled into the UI or represented as a
// recorded contract run. Actual UI data comes exclusively from evidence.json.
function scenario(crossing: boolean): Scenario {
  return {
    id: crossing ? "unit-crossed" : "unit-baseline",
    label: "Unit-test input",
    crossingEnabled: crossing,
    comparisonGroup: "unit-comparison",
    success: true,
    priceWad: "2000000000",
    externalSold0: crossing ? "200000000000000000" : "1000000000000000000",
    externalSold1: crossing ? "0" : "1600000000",
    externalBaseEquivalent0: crossing ? "200000000000000000" : "1800000000000000000",
    vaults: ["Vault A", "Vault B"].map((name) => ({ name, before0: "20000000000000000000", before1: "40000000000", lower: -201660, upper: -199260 })),
  };
}

describe("evidence claim boundaries", () => {
  test("the headline uses gross base equivalent, not token0 sales alone", () => {
    expect(compareRuns(scenario(true), scenario(false))).toMatchObject({ comparable: true, avoided: "1600000000000000000", reduction: "88.9%" });
  });

  test("undeclared or unequal starting states cannot receive a comparison headline", () => {
    const baseline = scenario(false);
    baseline.comparisonGroup = "different";
    expect(compareRuns(scenario(true), baseline).reduction).toBeUndefined();
    baseline.comparisonGroup = "unit-comparison";
    baseline.vaults[0].before0 = "19000000000000000000";
    expect(compareRuns(scenario(true), baseline).comparable).toBe(false);
  });

  test("missing gross volume and zero denominators do not become savings", () => {
    const crossed = scenario(true);
    delete crossed.externalBaseEquivalent0;
    expect(compareRuns(crossed, scenario(false)).reduction).toBeUndefined();
    crossed.externalBaseEquivalent0 = "0";
    const baseline = scenario(false);
    baseline.externalBaseEquivalent0 = "0";
    expect(compareRuns(crossed, baseline).reduction).toBeUndefined();
  });

  test("tiny amounts and missing data remain distinct from zero", () => {
    expect(formatAmount(undefined, 18)).toBe("—");
    expect(formatAmount("0", 18)).toBe("0");
    expect(formatAmount("1", 18)).toBe("<0.000001");
    expect(formatAmount("1200001", 6)).toBe("1.200001");
  });

  test("floating-point asset inputs and unsupported schemas are rejected", () => {
    const record = { schemaVersion: 1, evidenceLevel: "model", scenarios: [scenario(true)], gates: [], limitations: [] };
    expect(parseEvidence(record).scenarios[0].priceWad).toBe("2000000000");
    expect(() => parseEvidence({ ...record, schemaVersion: 2 })).toThrow("schema version");
    expect(() => parseEvidence({ ...record, scenarios: [{ ...scenario(true), matched0: 800000000000000000 }] })).toThrow("decimal integer string");
  });

  test("call gas cannot be relabeled as a transaction receipt", () => {
    const crossed: Scenario = { ...scenario(true), gasScope: "clearinghouse-call-execution-only" };
    expect(gasLabel(crossed)).toBe("EVM call gas");
    delete crossed.gasScope;
    expect(gasLabel(crossed)).toBe("Gas · scope unconfirmed");
  });
});
