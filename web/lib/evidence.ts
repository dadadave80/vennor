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
  comparisonGroup?: string;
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
  schemaVersion: 1;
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
}

export const pendingGates: Gate[] = [
  { id: "V2", label: "Independent vault bounds", status: "pending", detail: "Awaiting a generated result that checks each vault's own limits." },
  { id: "R1", label: "Atomic rollback", status: "pending", detail: "Awaiting a late-failure case with both vaults' state reconciled." },
  { id: "E1", label: "In-kind exit", status: "pending", detail: "Awaiting a redemption with management paused and the reference stale." },
];

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, optional = false): string | undefined {
  if (optional && (value === undefined || value === null)) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string.`);
  return value;
}

function amount(value: unknown, name: string): Amount | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error(`${name} must be a decimal integer string.`);
  return value;
}

function integer(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${name} must be a safe integer.`);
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
  for (const key of ["before0", "before1", "after0", "after1", "chargedCostQuote", "remainingBudgetQuote", "liquidity"] as const) result[key] = amount(item[key], `vault.${key}`);
  for (const key of ["beforeLower", "beforeUpper", "lower", "upper"] as const) result[key] = integer(item[key], `vault.${key}`);
  result.positionEpoch = scalar(item.positionEpoch, "vault.positionEpoch");
  return result;
}

function parseScenario(value: unknown, index: number): Scenario {
  const item = record(value, `scenario ${index}`);
  if (typeof item.crossingEnabled !== "boolean" || typeof item.success !== "boolean") throw new Error("Scenario crossingEnabled and success must be booleans.");
  const result: Scenario = {
    id: text(item.id, "scenario.id")!,
    label: text(item.label, "scenario.label")!,
    crossingEnabled: item.crossingEnabled,
    success: item.success,
    vaults: array(item.vaults, "scenario.vaults").map(parseVault),
  };
  for (const key of ["priceWad", "matched0", "matched1", "externalSold0", "externalSold1", "externalBaseEquivalent0", "grossRequestedBase0"] as const) result[key] = amount(item[key], `scenario.${key}`);
  for (const key of ["comparisonGroup", "gasScope", "detail", "test"] as const) result[key] = text(item[key], `scenario.${key}`, true);
  result.gasUsed = scalar(item.gasUsed, "scenario.gasUsed");
  return result;
}

export function parseEvidence(value: unknown): Evidence {
  const item = record(value, "Evidence");
  if (item.schemaVersion !== 1) throw new Error("Unsupported evidence schema version.");
  const summary = item.summary === undefined ? undefined : record(item.summary, "summary");
  if (item.sourceDirty !== undefined && typeof item.sourceDirty !== "boolean") throw new Error("sourceDirty must be a boolean.");
  const result: Evidence = {
    schemaVersion: 1,
    generatedAt: text(item.generatedAt, "generatedAt", true),
    sourceRevision: text(item.sourceRevision, "sourceRevision", true),
    sourceTreeDigest: text(item.sourceTreeDigest, "sourceTreeDigest", true),
    sourceDirty: item.sourceDirty as boolean | undefined,
    evidenceLevel: text(item.evidenceLevel, "evidenceLevel")!,
    tokenScope: text(item.tokenScope, "tokenScope", true),
    gasScope: text(item.gasScope, "gasScope", true),
    scenarios: array(item.scenarios, "scenarios").map(parseScenario),
    gates: array(item.gates, "gates").map((value, index) => {
      const gate = record(value, `gate ${index}`);
      if (gate.status !== "pass" && gate.status !== "pending" && gate.status !== "fail") throw new Error("Unknown gate status.");
      return { id: text(gate.id, "gate.id")!, label: text(gate.label, "gate.label")!, status: gate.status, test: text(gate.test, "gate.test", true), detail: text(gate.detail, "gate.detail", true) };
    }),
    limitations: array(item.limitations, "limitations").map((value) => text(value, "limitation")!),
  };
  if (new Set(result.scenarios.map((scenario) => scenario.id)).size !== result.scenarios.length) throw new Error("Duplicate scenario IDs.");
  if (summary) result.summary = {
    solidityTestsPassed: count(summary.solidityTestsPassed, "summary.solidityTestsPassed"),
    pythonTestsPassed: count(summary.pythonTestsPassed, "summary.pythonTestsPassed"),
    fuzzRuns: count(summary.fuzzRuns, "summary.fuzzRuns"),
    crossFixtures: count(summary.crossFixtures, "summary.crossFixtures"),
  };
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
  return lower === undefined || upper === undefined ? "—" : `${lower.toLocaleString("en-US")} / ${upper.toLocaleString("en-US")}`;
}

export function gasLabel(scenario?: Scenario, evidence?: Evidence | null): string {
  const scope = scenario?.gasScope ?? evidence?.gasScope;
  if (scope === "clearinghouse-call-execution-only") return "EVM call gas";
  if (scope === "transaction-receipt") return "Transaction gas";
  return "Gas · scope unconfirmed";
}

export function compareRuns(crossing?: Scenario, baseline?: Scenario) {
  const declared = Boolean(crossing?.comparisonGroup && crossing.comparisonGroup === baseline?.comparisonGroup);
  const completeState = Boolean(crossing && baseline && crossing.vaults.length === 2 && baseline.vaults.length === 2 && crossing.priceWad !== undefined && baseline.priceWad !== undefined && [...crossing.vaults, ...baseline.vaults].every((vault) => vault.before0 !== undefined && vault.before1 !== undefined && vault.lower !== undefined && vault.upper !== undefined));
  const stateMatches = completeState && crossing!.priceWad === baseline!.priceWad && crossing!.vaults.every((vault, index) => {
    const other = baseline!.vaults[index];
    return vault.name === other.name && vault.before0 === other.before0 && vault.before1 === other.before1 && vault.lower === other.lower && vault.upper === other.upper;
  });
  const comparable = declared && stateMatches && crossing?.success && baseline?.success && crossing.crossingEnabled && !baseline.crossingEnabled;
  let avoided: string | undefined;
  let reduction: string | undefined;
  if (comparable && crossing.externalBaseEquivalent0 !== undefined && baseline.externalBaseEquivalent0 !== undefined) {
    const gross = BigInt(baseline.externalBaseEquivalent0);
    const actual = BigInt(crossing.externalBaseEquivalent0);
    if (gross >= actual) {
      avoided = (gross - actual).toString();
      if (gross > 0n) reduction = `${Number(((gross - actual) * 1000n + gross / 2n) / gross) / 10}%`;
    }
  }
  return { comparable: Boolean(comparable), declared, stateMatches, avoided, reduction };
}
