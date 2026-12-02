import { describe, expect, test } from "bun:test";
import { compareRuns, executionLabel, formatAmount, gasLabel, parseEvidence, type Scenario } from "../lib/evidence";

// Unit-test inputs only: these are not bundled into the UI or represented as a
// recorded contract run. Actual UI data comes exclusively from evidence.json.
function scenario(crossing: boolean): Scenario {
  return {
    id: crossing ? "unit-crossed" : "unit-baseline",
    label: "Unit-test input",
    crossingEnabled: crossing,
    comparisonGroup: "unit-comparison",
    success: true,
    openingStateId: "unit-setup",
    objectiveIds: ["signed-a", "signed-b"],
    grossRequestedBase0: "1800000000000000000",
    priceWad: "2000000000",
    externalSold0: crossing ? "200000000000000000" : "1000000000000000000",
    externalSold1: crossing ? "0" : "1600000000",
    externalBaseEquivalent0: crossing ? "200000000000000000" : "1800000000000000000",
    vaults: ["Vault A", "Vault B"].map((name) => ({
      name,
      before0: "20000000000000000000",
      before1: "40000000000",
      beforeLower: -201540,
      beforeUpper: -199140,
      lower: -201660,
      upper: -199260,
    })),
  };
}

describe("evidence claim boundaries", () => {
  test("the headline uses gross base equivalent, not token0 sales alone", () => {
    expect(compareRuns(scenario(true), scenario(false))).toMatchObject({
      comparable: true,
      avoided: "1600000000000000000",
      reduction: "88.9%",
    });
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
    const record = {
      schemaVersion: 1,
      evidenceLevel: "model",
      scenarios: [scenario(true)],
      gates: [],
      limitations: [],
    };
    expect(parseEvidence(record).scenarios[0].priceWad).toBe("2000000000");
    expect(() => parseEvidence({ ...record, schemaVersion: 3 })).toThrow("schema version");
    expect(() =>
      parseEvidence({ ...record, scenarios: [{ ...scenario(true), matched0: 800000000000000000 }] })
    ).toThrow("decimal integer string");
  });

  test("call gas cannot be relabeled as a transaction receipt", () => {
    const crossed: Scenario = { ...scenario(true), gasScope: "clearinghouse-call-execution-only" };
    expect(gasLabel(crossed)).toBe("EVM call gas");
    delete crossed.gasScope;
    expect(gasLabel(crossed)).toBe("Gas · scope unconfirmed");
  });
});

test("controlled comparisons require shared opening state, ranges and equivalent signed objectives", () => {
  const a = scenario(true), b = scenario(false);
  for (
    const patch of [
      { openingStateId: "different" },
      { objectiveIds: ["a", "different"] as [string, string] },
      { grossRequestedBase0: undefined },
      { success: false },
    ]
  ) {
    const comparison = compareRuns(a, { ...b, ...patch });
    expect(comparison.comparable).toBe(false);
    expect(comparison.reasons.length).toBeGreaterThan(0);
  }
});
test("the historical evidence retains its measured 88.9% inventory delta only for the verified artifact", async () => {
  const bytes = await Bun.file(new URL("../../evidence/run.json", import.meta.url)).arrayBuffer();
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const raw = JSON.parse(new TextDecoder().decode(bytes)), e = parseEvidence(raw, hash);
  expect(compareRuns(e.scenarios[0], e.scenarios[1]).reduction).toBe("88.9%");
  expect(compareRuns(...parseEvidence(raw, "wrong").scenarios.slice(0, 2)).reduction).toBeUndefined();
});

test("an increase in external inventory is visible even for quantities beyond floating-point precision", () => {
  const high = scenario(true), low = scenario(false);
  high.externalBaseEquivalent0 = "100000000000000000000000000000000000000";
  low.externalBaseEquivalent0 = "1";
  const c = compareRuns(high, low);
  expect(c.excess).toBe("99999999999999999999999999999999999999");
  expect(c.increase).toBe("9999999999999999999999999999999999999900%");
});

test("bound v2 cases retain the standalone leg and reject a scenario copied from another run", async () => {
  const raw = await Bun.file(new URL("../../evidence/run.json", import.meta.url)).json();
  raw.schemaVersion = 2;
  raw.runId = "unit-test";
  raw.sourcePreDigest = raw.sourcePostDigest = raw.sourceTreeDigest;
  raw.scenarios.push({
    ...structuredClone(raw.scenarios[1]),
    id: "standalone",
    vaults: [raw.scenarios[1].vaults[0]],
  });
  for (const s of raw.scenarios) {
    s.runId = raw.runId;
    s.executionMode = s.id === "standalone" ? "single" : "paired";
    for (const suffix of s.executionMode === "paired" ? ["A", "B"] : ["A"]) {
      s["sellToken0" + suffix] = suffix === "A";
      for (const field of ["sold", "matchedSell", "matchedBuy", "residualSell", "residualBuy"]) {
        s[field + suffix] = "0";
      }
      s["explicitFee" + suffix + "Quote"] = "0";
    }
  }
  const e = parseEvidence(raw);
  expect(e.runId).toBe("unit-test");
  expect(e.scenarios[4].fills?.length).toBe(1);
  expect(e.scenarios[4].executionMode).toBe("single");
  raw.scenarios[4].runId = "older-run";
  expect(() => parseEvidence(raw)).toThrow("identity");
});

const published = Bun.file(new URL("../public/evidence.json", import.meta.url));

test("the published recording parses, including the standalone scenario in the pre-flow format", async () => {
  const bytes = await published.arrayBuffer();
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const raw = JSON.parse(new TextDecoder().decode(bytes));
  expect(parseEvidence(raw, hash).scenarios.map(s => s.id)).toContain("flow-then-settle");
  raw.scenarios = raw.scenarios.filter((s: { id: string }) => s.id !== "flow-then-settle");
  expect(parseEvidence(raw).scenarios.map(s => s.id)).toContain("standalone");
});

test("a six-scenario run preserves the recorded amounts and distinct flow identifiers", async () => {
  const raw = await published.json();
  raw.scenarios[5].flowIntentDigest = "0x" + "2".repeat(64);
  const e = parseEvidence(raw);
  expect(e.scenarios).toHaveLength(6);
  const flow = e.scenarios.find((s) => s.id === "flow-then-settle")!;
  expect(flow.executionMode).toBe("single");
  expect(flow.fills).toHaveLength(1);
  expect(flow.fills![0]).toMatchObject({
    sold: raw.scenarios[5].soldA,
    flowSell: raw.scenarios[5].flowSellA,
    flowBuy: raw.scenarios[5].flowBuyA,
  });
  expect([flow.flowId, flow.flowIntentDigest]).toEqual([raw.scenarios[5].flowId, raw.scenarios[5].flowIntentDigest]);
});

test("a flow scenario whose sold plus flowSell differs from the requested size is rejected", async () => {
  const raw = await published.json();
  raw.scenarios[5].flowSellA = String(BigInt(raw.scenarios[5].flowSellA) + 1n);
  expect(() => parseEvidence(raw)).toThrow("requested size");
  const missing = await published.json();
  delete missing.scenarios[5].flowIntentDigest;
  expect(() => parseEvidence(missing)).toThrow("flowIntentDigest");
});

test("a repeated scenario id is rejected", async () => {
  const repeated = await published.json();
  repeated.scenarios.push(structuredClone(repeated.scenarios[5]));
  expect(() => parseEvidence(repeated)).toThrow("Duplicate");
  const renamed = await published.json();
  renamed.scenarios[5].id = "standalone";
  expect(() => parseEvidence(renamed)).toThrow("Duplicate");
});

test("a flow scenario with two vaults is rejected", async () => {
  const raw = await published.json();
  raw.scenarios[5].vaults.push(structuredClone(raw.scenarios[0].vaults[1]));
  expect(() => parseEvidence(raw)).toThrow("participants");
});

// The recorded order sells token0. Exercise the token1 conversion with a matching quote amount.
test("a token1 flow scenario checks sold plus flowSell against grossRequestedBase0 at the recorded price", async () => {
  const raw = await published.json(), s = raw.scenarios[5];
  const price = BigInt(s.priceWad), flow1 = 800000000n, sold1 = 1200000000n;
  Object.assign(s, {
    sellToken0A: false,
    soldA: String(sold1),
    matchedSellA: "0",
    matchedBuyA: "0",
    residualSellA: String(sold1),
    flowSellA: String(flow1),
    grossRequestedBase0: String((sold1 + flow1) * 10n ** 18n / price),
  });
  const flow = parseEvidence(raw).scenarios.find((x) => x.id === "flow-then-settle")!;
  expect(flow.fills![0]).toMatchObject({ sellToken0: false, sold: String(sold1), flowSell: String(flow1) });
  s.flowSellA = String(flow1 + 10n ** 9n);
  expect(() => parseEvidence(raw)).toThrow("requested size");
});

test("the flow scenario has its own execution label; other single scenarios stay standalone", async () => {
  const e = parseEvidence(await published.json());
  const label = (id: string) => executionLabel(e.scenarios.find((s) => s.id === id)!);
  expect(label("flow-then-settle")).toEqual({ mode: "Flow, then settlement", stage: "Flow fill, then settlement" });
  expect(label("standalone")).toEqual({ mode: "Standalone execution", stage: "Standalone fill" });
  expect(label("crossed").mode).toBe("Crossing enabled");
  expect(label("crossing-disabled")).toEqual({ mode: "Crossing disabled", stage: null });
});
