// Branch steps describe the actual ordering of request executions; state digests also cover the
// intervening market events, position changes and fee allocation in the linked replay artifacts.
import { type LegComparison, type Rational, validateArtifact, validateLegComparison } from "@vennor/sdk";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Obj : {};
const digest = (v: unknown): v is string => typeof v === "string" && /^(0x)?[0-9a-f]{64}$/i.test(v);
const time = (v: unknown): number =>
  typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v
    ? Date.parse(v)
    : NaN;
const gcd = (a: bigint, b: bigint): bigint => b ? gcd(b, a % b) : a < 0n ? -a : a;
function add(a: Rational, n: bigint, d: bigint): Rational {
  const u = BigInt(a.numerator) * d + n * BigInt(a.denominator), v = BigInt(a.denominator) * d, g = gcd(u, v);
  return { numerator: String(u / g), denominator: String(v / g) };
}
function equal(a: Rational, b: Rational) {
  return BigInt(a.numerator) * BigInt(b.denominator) === BigInt(b.numerator) * BigInt(a.denominator);
}
function net(leg: LegComparison) {
  const vd = leg.assetsAfterVennor, alt = leg.assetsAfterAlternative;
  const wad = 10n ** 18n;
  let value = add(
    { numerator: "0", denominator: "1" },
    (BigInt(vd.token0) - BigInt(alt.token0)) * BigInt(leg.markQuoteWad) +
      (BigInt(vd.token1) - BigInt(alt.token1)) * wad,
    wad,
  );
  for (const [lines, sign] of [[leg.vennorCosts, -1n], [leg.alternativeCosts, 1n]] as const) {
    for (const c of lines) {
      if (c.representation === "additional" && (c.payer === "operator" || c.payer === "vault")) {
        value = add(value, sign * BigInt(c.amountQuote.numerator), BigInt(c.amountQuote.denominator));
      }
    }
  }
  return value;
}
export interface IndependentResult {
  requestId: string;
  baseline: string;
  leg: LegComparison | null;
  missing: string[];
  netGainQuote: Rational | null;
}
export function assessIndependent(input: unknown): IndependentResult {
  const r = obj(input), checked = validateLegComparison(r.leg);
  const missing = new Set<string>();
  const leg = checked.ok ? checked.value : null;
  const id = leg?.requestId ?? String(obj(r.leg).requestId ?? "Unidentified request");
  const incomplete = (s: string) => {
    missing.add(s);
  };
  if (!leg || leg.baseline === "cross-disabled-batch") incomplete("A validated independent-execution leg");
  const selected = obj(r.selectedBranch), alternative = obj(r.alternativeBranch);
  const mark = time(leg?.evaluationAt);
  if (
    !digest(selected.startState) || selected.startState !== alternative.startState || !leg ||
    leg.initialState.sha256 !== String(selected.startState).replace(/^0x/, "")
  ) {
    incomplete("A shared pre-decision state");
  }
  if (!Number.isFinite(time(selected.startAt)) || selected.startAt !== alternative.startAt) {
    incomplete("A shared pre-decision time");
  }
  const orderedIds: string[][] = [], objectives: Map<string, string>[] = [];
  for (const [name, branch] of [["Selected", selected], ["Independent", alternative]] as const) {
    const ids: string[] = [], objectivesById = new Map<string, string>();
    if (!validateArtifact(branch.liquidityHistory).ok) incomplete(name + " liquidity history");
    if (!validateArtifact(branch.feeOwnershipHistory).ok) incomplete(name + " fee ownership history");
    if (!validateArtifact(branch.opportunitySet).ok) incomplete(name + " available alternatives");
    const steps = Array.isArray(branch.steps) ? branch.steps : [];
    if (steps.length > 1 && !validateArtifact(branch.orderSensitivity).ok) {
      incomplete(name + " execution-order sensitivity");
    }
    let previousTime = time(branch.startAt), previousState = branch.startState;
    for (const item of steps) {
      const step = obj(item),
        ready = time(step.readyAt),
        decided = time(step.decidedAt),
        executed = time(step.executedAt),
        quoteTime = time(step.quoteAvailableAt);
      if (
        !(time(branch.startAt) <= ready && ready <= decided && quoteTime <= decided && decided <= executed &&
          previousTime <= executed && executed <= mark)
      ) {
        incomplete(name + " readiness, quote cutoff or execution order");
      }
      const bridge = obj(step.interveningHistory);
      if (
        !digest(step.beforeState) || !digest(step.afterState) || (step.beforeState !== previousState &&
          !(bridge.fromState === previousState && bridge.toState === step.beforeState &&
            validateArtifact(bridge.artifact).ok))
      ) {
        incomplete(name + " intervening state transitions");
      }
      previousState = step.afterState;
      if (
        typeof step.requestId !== "string" || objectivesById.has(step.requestId) ||
        !digest(step.objectiveDigest)
      ) incomplete(name + " request objectives");
      else {
        ids.push(step.requestId);
        objectivesById.set(step.requestId, step.objectiveDigest);
      }
      previousTime = executed;
    }
    if (!objectivesById.has(id)) incomplete(name + " execution of this request");
    orderedIds.push(ids);
    objectives.push(objectivesById);
  }
  if (
    objectives[0].size !== objectives[1].size ||
    [...objectives[0]].some(([k, v]) => objectives[1].get(k) !== v)
  ) {
    incomplete("Equivalent signed objectives across branches");
  }
  if (leg) {
    if (JSON.stringify(orderedIds[1]) !== JSON.stringify(leg.alternativeOrder)) {
      incomplete("Independent execution order");
    }
    for (const part of leg.missingComponents) incomplete(part);
    for (
      const [name, costs] of [["Selected", leg.vennorCosts], ["Independent", leg.alternativeCosts]] as const
    ) {
      for (const kind of ["network", "solver", "delay", "other"] as const) {
        if (!costs.some((c) => c.kind === kind)) incomplete(name + " " + kind + " cost");
      }
      if (
        new Set(costs.map((c) => JSON.stringify([c.kind, c.scope, c.payer, c.artifact.sha256]))).size !==
          costs.length
      ) incomplete(name + " duplicate cost lines");
    }
    if (!leg.netGainQuote || !equal(net(leg), leg.netGainQuote)) incomplete("Reconciled signed net gain");
  }
  return {
    requestId: id,
    baseline: leg?.baseline ?? "independent",
    leg,
    missing: [...missing],
    netGainQuote: leg && !missing.size ? net(leg) : null,
  };
}
