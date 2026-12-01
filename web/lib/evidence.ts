import { assessIndependent, type IndependentResult } from "./independent";
export type Amount = string;

export interface VaultEvidence {
  name: string;
  before0?: Amount;
  before1?: Amount;
  after0?: Amount;
  after1?: Amount;
  chargedCostQuote?: Amount;
  remainingBudgetQuote?: Amount;
  beforeLower?: number;
  beforeUpper?: number;
  lower?: number;
  upper?: number;
  liquidity?: Amount;
  positionEpoch?: Amount | number;
}

export interface Scenario {
  id: string;
  label: string;
  crossingEnabled: boolean;
  executionMode?: "paired" | "single";
  runId?: string;
  fills?: {
    sellToken0: boolean;
    sold: string;
    matchedSell: string;
    matchedBuy: string;
    residualSell: string;
    residualBuy: string;
    explicitFeeQuote: string;
    flowSell?: string;
    flowBuy?: string;
    flowLossQuote?: string;
  }[];
  flowId?: string;
  flowIntentDigest?: string;
  comparisonGroup?: string;
  openingStateId?: string;
  objectiveIds?: [string, string];
  priceWad?: Amount;
  matched0?: Amount;
  matched1?: Amount;
  externalSold0?: Amount;
  externalSold1?: Amount;
  externalBaseEquivalent0?: Amount;
  grossRequestedBase0?: Amount;
  gasUsed?: Amount | number;
  gasScope?: string;
  success: boolean;
  vaults: VaultEvidence[];
  detail?: string;
  test?: string;
}

export interface Gate {
  id: string;
  label: string;
  status: "pass" | "pending" | "fail";
  test?: string;
  detail?: string;
}

export interface Evidence {
  schemaVersion: 1 | 2;
  runId?: string;
  manifestSha256?: string;
  generatedAt?: string;
  sourceRevision?: string;
  sourceTreeDigest?: string;
  sourceDirty?: boolean;
  evidenceLevel: string;
  tokenScope?: string;
  gasScope?: string;
  summary?: {
    solidityTestsPassed?: number;
    pythonTestsPassed?: number;
    fuzzRuns?: number;
    crossFixtures?: number;
  };
  scenarios: Scenario[];
  gates: Gate[];
  limitations: string[];
  independent: IndependentResult[];
}

export const flowScenarioId = "flow-then-settle";

/** The execution label of a scenario, and the label of its crossing stage when that stage is not a cross. */
export function executionLabel(s: Pick<Scenario, "id" | "executionMode" | "crossingEnabled">) {
  if (s.id === flowScenarioId) return { mode: "Flow, then settlement", stage: "Flow fill, then settlement" };
  if (s.executionMode === "single") return { mode: "Standalone execution", stage: "Standalone fill" };
  return { mode: s.crossingEnabled ? "Crossing enabled" : "Crossing disabled", stage: null };
}

export const pendingGates: Gate[] = [
  {
    id: "V2",
    label: "Independent vault bounds",
    status: "pending",
    detail: "Awaiting a generated result that checks each vault's own limits.",
  },
  {
    id: "R1",
    label: "Atomic rollback",
    status: "pending",
    detail: "Awaiting a late-failure case with both vaults' state reconciled.",
  },
  {
    id: "E1",
    label: "In-kind exit",
    status: "pending",
    detail: "Awaiting a redemption with management paused and the reference stale.",
  },
];

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, optional = false): string | undefined {
  if (optional && (value === undefined || value === null)) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string.`);
  return value;
}

function amount(value: unknown, name: string): Amount | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`${name} must be a decimal integer string.`);
  }
  return value;
}

function integer(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer.`);
  }
  return value;
}

function count(value: unknown, name: string): number | undefined {
  const result = integer(value, name);
  if (result !== undefined && result < 0) throw new Error(`${name} cannot be negative.`);
  return result;
}

function scalar(value: unknown, name: string): Amount | number | undefined {
  return typeof value === "number" ? count(value, name) : amount(value, name);
}

function array(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array.`);
  return value;
}

function parseVault(value: unknown, index: number): VaultEvidence {
  const item = record(value, `vault ${index}`);
  const result: VaultEvidence = { name: text(item.name, "vault.name")! };
  for (
    const key of [
      "before0",
      "before1",
      "after0",
      "after1",
      "chargedCostQuote",
      "remainingBudgetQuote",
      "liquidity",
    ] as const
  ) result[key] = amount(item[key], `vault.${key}`);
  for (const key of ["beforeLower", "beforeUpper", "lower", "upper"] as const) {
    result[key] = integer(item[key], `vault.${key}`);
  }
  result.positionEpoch = scalar(item.positionEpoch, "vault.positionEpoch");
  return result;
}

// These four immutable recorded runs share BenchmarkTest._record's fresh setUp and signed intents
// within each group. The digest covers the entire published manifest, including the source tree.
const archivedManifestSha256 = "54cd3130af3c5a722064e9701632a6fd2fa62faf1cae421cfcf6fe47b1b6ad76";
function parseScenario(value: unknown, index: number, archived: boolean): Scenario {
  const item = record(value, `scenario ${index}`);
  if (typeof item.crossingEnabled !== "boolean" || typeof item.success !== "boolean") {
    throw new Error("Scenario crossingEnabled and success must be booleans.");
  }
  const result: Scenario = {
    id: text(item.id, "scenario.id")!,
    label: text(item.label, "scenario.label")!,
    crossingEnabled: item.crossingEnabled,
    success: item.success,
    vaults: array(item.vaults, "scenario.vaults").map(parseVault),
  };
  for (
    const key of [
      "priceWad",
      "matched0",
      "matched1",
      "externalSold0",
      "externalSold1",
      "externalBaseEquivalent0",
      "grossRequestedBase0",
    ] as const
  ) result[key] = amount(item[key], `scenario.${key}`);
  for (const key of ["comparisonGroup", "gasScope", "detail", "test"] as const) {
    result[key] = text(item[key], `scenario.${key}`, true);
  }
  if (archived && result.comparisonGroup) {
    const suite = "BenchmarkTest._record/" + result.comparisonGroup;
    result.openingStateId = suite + "/setUp";
    result.objectiveIds = [suite + "/intentA", suite + "/intentB"];
    result.test = "test/Benchmark.t.sol · BenchmarkTest._record";
  } else {
    const digest = (x: unknown) => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x);
    if (digest(item.openingStateDigest)) result.openingStateId = String(item.openingStateDigest);
    if (
      Array.isArray(item.objectiveDigests) && item.objectiveDigests.length === 2 &&
      item.objectiveDigests.every(digest)
    ) {
      result.objectiveIds = [item.objectiveDigests[0], item.objectiveDigests[1]];
    }
  }
  result.gasUsed = scalar(item.gasUsed, "scenario.gasUsed");
  return result;
}

export function parseEvidence(value: unknown, fileSha256?: string): Evidence {
  const item = record(value, "Evidence");
  if (item.schemaVersion !== 1 && item.schemaVersion !== 2) {
    throw new Error("Unsupported evidence schema version.");
  }
  const runId = item.schemaVersion === 2 ? text(item.runId, "runId") : undefined;
  const summary = item.summary === undefined ? undefined : record(item.summary, "summary");
  if (item.sourceDirty !== undefined && typeof item.sourceDirty !== "boolean") {
    throw new Error("sourceDirty must be a boolean.");
  }
  const result: Evidence = {
    schemaVersion: item.schemaVersion,
    runId,
    manifestSha256: fileSha256,
    generatedAt: text(item.generatedAt, "generatedAt", true),
    sourceRevision: text(item.sourceRevision, "sourceRevision", true),
    sourceTreeDigest: text(item.sourceTreeDigest, "sourceTreeDigest", true),
    sourceDirty: item.sourceDirty as boolean | undefined,
    evidenceLevel: text(item.evidenceLevel, "evidenceLevel")!,
    tokenScope: text(item.tokenScope, "tokenScope", true),
    gasScope: text(item.gasScope, "gasScope", true),
    scenarios: array(item.scenarios, "scenarios").map((value, index) =>
      parseScenario(value, index, fileSha256 === archivedManifestSha256)
    ),
    gates: array(item.gates, "gates").map((value, index) => {
      const gate = record(value, `gate ${index}`);
      if (gate.status !== "pass" && gate.status !== "pending" && gate.status !== "fail") {
        throw new Error("Unknown gate status.");
      }
      return {
        id: text(gate.id, "gate.id")!,
        label: text(gate.label, "gate.label")!,
        status: gate.status,
        test: text(gate.test, "gate.test", true),
        detail: text(gate.detail, "gate.detail", true),
      };
    }),
    independent: item.independentComparisons === undefined
      ? []
      : array(item.independentComparisons, "independentComparisons").map(assessIndependent),
    limitations: array(item.limitations, "limitations").map((value) => text(value, "limitation")!),
  };
  if (item.schemaVersion === 2) {
    const assets = array(item.assets, "assets").map((a) => record(a, "asset"));
    if (
      assets.length !== 2 || assets[0].symbol !== "WETH fixture" || assets[0].decimals !== 18 ||
      assets[1].symbol !== "USDC fixture" || assets[1].decimals !== 6
    ) throw Error("Unsupported fixture assets.");
    if (
      !result.sourceTreeDigest || result.sourceTreeDigest !== item.sourcePreDigest ||
      result.sourceTreeDigest !== item.sourcePostDigest
    ) throw Error("Source tree changed during verification.");
    const ids = result.scenarios.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw Error("Duplicate scenario IDs.");
    const expected = new Set([
      "crossed",
      "crossing-disabled",
      "same-direction-enabled",
      "same-direction-disabled",
      "standalone",
    ]);
    if (ids.includes(flowScenarioId)) expected.add(flowScenarioId);
    if (
      result.scenarios.length !== expected.size || !result.sourceTreeDigest ||
      !/^[0-9a-f]{64}$/i.test(result.sourceTreeDigest)
    ) throw Error("Incomplete run evidence.");
    for (const [i, s] of result.scenarios.entries()) {
      const raw = record((item.scenarios as unknown[])[i], "scenario");
      const single = s.id === "standalone" || s.id === flowScenarioId;
      if (
        !expected.delete(s.id) || raw.runId !== runId ||
        raw.executionMode !== (single ? "single" : "paired") ||
        s.vaults.length !== (single ? 1 : 2)
      ) throw Error("Scenario run identity or participants disagree.");
      s.runId = runId;
      s.executionMode = single ? "single" : "paired";
      const atoms = (key: string) => {
        const v = amount(raw[key], "scenario." + key);
        if (!v) throw Error("Missing " + key);
        return v;
      };
      s.fills = s.vaults.map((_, index) => {
        const suffix = index === 0 ? "A" : "B";
        if (typeof raw["sellToken0" + suffix] !== "boolean") throw Error("Missing sale direction.");
        return {
          sellToken0: raw["sellToken0" + suffix] as boolean,
          sold: atoms("sold" + suffix),
          matchedSell: atoms("matchedSell" + suffix),
          matchedBuy: atoms("matchedBuy" + suffix),
          residualSell: atoms("residualSell" + suffix),
          residualBuy: atoms("residualBuy" + suffix),
          explicitFeeQuote: atoms("explicitFee" + suffix + "Quote"),
        };
      });
      if (s.id === flowScenarioId) {
        const hash = (key: string) => {
          const v = raw[key];
          if (typeof v !== "string" || !/^0x[0-9a-f]{64}$/i.test(v)) throw Error("Missing " + key);
          return v;
        };
        const fill = s.fills[0];
        fill.flowSell = atoms("flowSellA");
        fill.flowBuy = atoms("flowBuyA");
        fill.flowLossQuote = atoms("flowLossAQuote");
        s.flowId = hash("flowId");
        s.flowIntentDigest = hash("flowIntentDigest");
        // The recorded requested size is grossRequestedBase0, the Intent's sellAmount in token0 units.
        const requested = BigInt(fill.sold) + BigInt(fill.flowSell);
        const price = BigInt(s.priceWad ?? 0);
        if (
          s.grossRequestedBase0 === undefined || price === 0n ||
          BigInt(s.grossRequestedBase0) !== (fill.sellToken0 ? requested : requested * 10n ** 18n / price)
        ) throw Error("Flow scenario sold plus flowSell disagrees with the requested size.");
      }
    }
  }
  if (new Set(result.scenarios.map((scenario) => scenario.id)).size !== result.scenarios.length) {
    throw new Error("Duplicate scenario IDs.");
  }
  if (summary) {
    result.summary = {
      solidityTestsPassed: count(summary.solidityTestsPassed, "summary.solidityTestsPassed"),
      pythonTestsPassed: count(summary.pythonTestsPassed, "summary.pythonTestsPassed"),
      fuzzRuns: count(summary.fuzzRuns, "summary.fuzzRuns"),
      crossFixtures: count(summary.crossFixtures, "summary.crossFixtures"),
    };
  }
  return result;
}

export function formatAmount(value: Amount | undefined, decimals: number, places = 6): string {
  if (value === undefined) return "—";
  const atomic = BigInt(value);
  const unit = 10n ** BigInt(decimals);
  const whole = (atomic / unit).toLocaleString("en-US");
  const fraction = (atomic % unit).toString().padStart(decimals, "0");
  const meaningful = fraction.replace(/0+$/, "");
  if (!meaningful) return whole;
  const visible = meaningful.slice(0, places);
  if (atomic > 0n && atomic < unit && /^0+$/.test(visible)) return `<0.${"0".repeat(places - 1)}1`;
  return `${whole}.${visible}${meaningful.length > places ? "…" : ""}`;
}

export function evidenceLabel(level: string | undefined): string {
  if (!level || level === "pending") return "Evidence pending";
  const labels: Record<string, string> = {
    "local-canonical-core": "Local canonical v4",
    "model": "Reference model",
    "local-model": "Reference model",
    "fork": "Fork execution",
    "testnet": "Public testnet",
  };
  return labels[level] ?? `Evidence: ${level}`;
}

export function numberLabel(value: Amount | number | undefined): string {
  return value === undefined ? "—" : BigInt(value).toLocaleString("en-US");
}

export function tickRange(lower?: number, upper?: number): string {
  return lower === undefined || upper === undefined
    ? "—"
    : `${lower.toLocaleString("en-US")} / ${upper.toLocaleString("en-US")}`;
}

export function gasLabel(scenario?: Scenario, evidence?: Evidence | null): string {
  const scope = scenario?.gasScope ?? evidence?.gasScope;
  if (scope === "clearinghouse-call-execution-only") return "EVM call gas";
  if (scope === "transaction-receipt") return "Transaction gas";
  return "Gas · scope unconfirmed";
}

export function compareRuns(crossing?: Scenario, baseline?: Scenario) {
  const declared = Boolean(
    crossing?.comparisonGroup && crossing.comparisonGroup === baseline?.comparisonGroup,
  );
  const reasons: string[] = [];
  if (!crossing || !baseline) reasons.push("Both recorded runs are needed.");
  if (crossing?.runId !== baseline?.runId) reasons.push("Run identities differ.");
  if (!declared) reasons.push("Comparison groups differ or are unavailable.");
  if (!crossing?.success || !baseline?.success) {
    reasons.push("At least one successful execution is missing.");
  }
  if (!crossing?.crossingEnabled || baseline?.crossingEnabled) {
    reasons.push("The crossing settings differ from the selected method.");
  }
  if (!crossing?.openingStateId || crossing.openingStateId !== baseline?.openingStateId) {
    reasons.push("Opening state identity is missing or differs.");
  }
  if (
    !crossing?.objectiveIds || !baseline?.objectiveIds ||
    crossing.objectiveIds.some((id, i) => id !== baseline.objectiveIds![i])
  ) reasons.push("Equivalent signed objectives are unverified.");
  const fields = ["name", "before0", "before1", "beforeLower", "beforeUpper", "lower", "upper"] as const;
  const stateMatches = !!crossing && !!baseline && crossing.vaults.length === 2 &&
    baseline.vaults.length === 2 &&
    !!crossing.priceWad && crossing.priceWad === baseline.priceWad && !!crossing.grossRequestedBase0 &&
    crossing.grossRequestedBase0 === baseline.grossRequestedBase0 &&
    crossing.vaults.every((vault, i) =>
      fields.every((f) => vault[f] !== undefined && vault[f] === baseline.vaults[i][f])
    );
  if (!stateMatches) {
    reasons.push("Opening assets, ranges, reference or requested quantity differ or are missing.");
  }
  const comparable = reasons.length === 0;
  let avoided: string | undefined;
  let reduction: string | undefined, increase: string | undefined;
  let excess: string | undefined;
  if (
    comparable && crossing?.externalBaseEquivalent0 !== undefined &&
    baseline?.externalBaseEquivalent0 !== undefined
  ) {
    const gross = BigInt(baseline.externalBaseEquivalent0);
    const actual = BigInt(crossing.externalBaseEquivalent0);
    const difference = gross >= actual ? gross - actual : actual - gross;
    if (gross >= actual) avoided = String(difference);
    else excess = String(difference);
    if (gross > 0n) {
      const tenths = (difference * 1000n + gross / 2n) / gross;
      const percentage = String(tenths / 10n) + (tenths % 10n ? "." + String(tenths % 10n) : "") + "%";
      if (gross >= actual) reduction = percentage;
      else increase = percentage;
    }
  }
  return {
    comparable,
    declared,
    stateMatches,
    avoided,
    excess,
    reduction,
    increase,
    reasons,
    gasDelta: comparable && crossing?.gasUsed !== undefined && baseline?.gasUsed !== undefined &&
        crossing.gasScope &&
        crossing.gasScope === baseline.gasScope
      ? (BigInt(crossing.gasUsed) - BigInt(baseline.gasUsed)).toString()
      : undefined,
  };
}
