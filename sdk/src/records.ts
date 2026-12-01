import { encodeAbiParameters, keccak256 } from "viem";
import { hasVennorPermissions, legacyHookMask } from "./hookPermissions";
import { validateIntentWire } from "./intent";
import type {
  Artifact,
  BlockRef,
  CostLine,
  DecisionRecord,
  EvaluationRecord,
  Evidence,
  LegComparison,
  LifecycleEvent,
  MarketContext,
  OperatorReviewRecord,
  Rational,
  RFQRecord,
  StudyRecord,
} from "./types";
import { isAddress, isHash, isInt24, isUint, type ValidationResult } from "./validation";

type Issue = { code: string; path: string };
type Check = (input: unknown, path: string, errors: Issue[]) => void;
type Validator<T> = (input: unknown) => ValidationResult<T>;
type Report = (code: string, relativePath?: string) => void;

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function scalar(code: string, accepts: (input: unknown) => boolean): Check {
  return (value, path, errors) => {
    if (!accepts(value)) errors.push({ code, path });
  };
}

function object<T>(fields: Record<keyof T, Check>): Check {
  return (value, path, errors) => {
    if (!isObject(value)) {
      errors.push({ code: "expected-object", path });
      return;
    }
    for (const key of Reflect.ownKeys(value)) {
      if (!Object.hasOwn(fields, key)) {
        errors.push({ code: "unknown-field", path: path + "." + String(key) });
      }
    }
    for (const [key, check] of Object.entries<Check>(fields)) {
      const at = path + "." + key;
      if (Object.hasOwn(value, key)) check(value[key], at, errors);
      else errors.push({ code: "missing-field", path: at });
    }
  };
}

function array(check: Check): Check {
  return (value, path, errors) => {
    if (!Array.isArray(value)) {
      errors.push({ code: "expected-array", path });
      return;
    }
    for (let i = 0; i < value.length; i++) check(value[i], path + "[" + i + "]", errors);
  };
}

function nullable(check: Check): Check {
  return (value, path, errors) => {
    if (value !== null) check(value, path, errors);
  };
}

function child<T>(validate: Validator<T>): Check {
  return (value, path, errors) => {
    const result = validate(value);
    if (!result.ok) {
      for (const issue of result.errors) {
        const suffix = issue.path.replace(/^\$\.?/, "").replace(/^\./, "");
        errors.push({ code: issue.code, path: suffix ? path + "." + suffix : path });
      }
    }
  };
}

function validator<T>(check: Check, semantics?: (value: T, report: Report) => void): Validator<T> {
  return (input) => {
    const errors: Issue[] = [];
    check(input, "$", errors);
    if (!errors.length) {
      semantics?.(
        input as T,
        (code, relativePath) => errors.push({ code, path: relativePath ? "$." + relativePath : "$" }),
      );
    }
    return errors.length ? { ok: false, errors } : { ok: true, value: input as T };
  };
}

const text = scalar("expected-string", (value) => typeof value === "string" && value.trim().length > 0);
const bool = scalar("expected-boolean", (value) => typeof value === "boolean");
const uint = scalar("invalid-uint256", (value) => isUint(value, 256));
const u64 = scalar("invalid-uint64", (value) => isUint(value, 64));
const addr = scalar("invalid-address", isAddress);
const hash = scalar("invalid-hash", isHash);
const tick = scalar("invalid-int24", isInt24);
const words = array(text);
const oneOf = (...options: string[]) =>
  scalar("invalid-enum", (value) => typeof value === "string" && options.includes(value));
const int = (min: number, max: number) =>
  scalar(
    "integer-out-of-range",
    (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
  );
const utc = scalar("invalid-utc", (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
});
const sha256 = scalar(
  "invalid-sha256",
  (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value),
);
const artifact = object<Artifact>({ pathOrUri: text, sha256 });
export const validateArtifact = validator<Artifact>(artifact);
const artifacts = array(artifact);
const block = object<BlockRef>({ chainId: uint, number: uint, hash, timestamp: u64 });
const rational = object<Rational>({
  numerator: scalar(
    "invalid-signed-integer",
    (value) => typeof value === "string" && /^(0|-?[1-9][0-9]*)$/.test(value),
  ),
  denominator: scalar("invalid-denominator", (value) => isUint(value) && value !== "0"),
});
const currency = object<MarketContext["currency0"]>({ address: addr, decimals: int(0, 255) });
const amounts = object<LegComparison["assetsAfterVennor"]>({ token0: uint, token1: uint });

function sameHex(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}
const zeroAddress = "0x0000000000000000000000000000000000000000";

function availableAtBlock(observation: BlockRef, cutoff: BlockRef) {
  return observation.chainId === cutoff.chainId && BigInt(observation.number) <= BigInt(cutoff.number) &&
    BigInt(observation.timestamp) <= BigInt(cutoff.timestamp) &&
    (observation.number !== cutoff.number ||
      (sameHex(observation.hash, cutoff.hash) && observation.timestamp === cutoff.timestamp));
}

export const validateMarketContext = validator<MarketContext>(
  object<MarketContext>({
    block,
    poolId: hash,
    clearinghouse: addr,
    currency0: currency,
    currency1: currency,
    staticFee: int(0, 1_000_000),
    tickSpacing: int(1, 32_767),
    hook: addr,
    oracle: addr,
    priceWad: uint,
    referenceTick: tick,
    oracleUpdatedAt: u64,
    domainName: oneOf("VennorClearinghouse"),
    domainVersion: oneOf("1"),
  }),
  (m, report) => {
    if (
      BigInt(m.currency0.address) >= BigInt(m.currency1.address) || m.currency0.address === zeroAddress
    ) report("currency-order", "currency0.address");
    for (const key of ["hook", "oracle", "clearinghouse"] as const) {
      if (m[key] === zeroAddress) {
        report("zero-address", key);
      }
    }
    if (!hasVennorPermissions(m.hook) && !hasVennorPermissions(m.hook, legacyHookMask)) {
      report("hook-permissions", "hook");
    }
    if (m.priceWad === "0") report("zero-price", "priceWad");
    if (m.referenceTick < -887272 || m.referenceTick >= 887272) {
      report("reference-tick-out-of-range", "referenceTick");
    }
    if (BigInt(m.oracleUpdatedAt) > BigInt(m.block.timestamp)) {
      report("future-reference", "oracleUpdatedAt");
    }
    const poolId = keccak256(encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, {
        type: "address",
      }],
      [
        m.currency0.address.toLowerCase() as `0x${string}`,
        m.currency1.address.toLowerCase() as `0x${string}`,
        m.staticFee,
        m.tickSpacing,
        m.hook.toLowerCase() as `0x${string}`,
      ],
    ));
    if (!sameHex(poolId, m.poolId)) report("pool-key-mismatch", "poolId");
  },
);

export const validateEvidence = validator<Evidence>(
  object<Evidence>({
    execution: oneOf("none", "model", "local-canonical", "fork", "public-testnet", "live-authorized"),
    input: oneOf("synthetic", "inferred-history", "operator-supplied", "operator-authorized-agent"),
    review: oneOf("none", "internal-agent", "operator-reviewed", "external-review"),
    artifacts,
  }),
  (e, report) => {
    if ((e.execution !== "none" || e.review !== "none") && !e.artifacts.length) {
      report("missing-evidence", "artifacts");
    }
  },
);

const provenance = object<DecisionRecord["fieldProvenance"][string]>({
  basis: oneOf("observed", "inferred", "operator-confirmed", "synthetic", "unknown"),
  availableAt: nullable(utc),
  artifact: nullable(artifact),
});
const fieldProvenance: Check = (value, path, errors) => {
  if (!isObject(value) || !Object.keys(value).length) {
    errors.push({ code: "missing-provenance", path });
    return;
  }
  for (const [field, entry] of Object.entries(value)) {
    if (!field.trim()) errors.push({ code: "empty-field-path", path });
    provenance(entry, path + "." + field, errors);
  }
};

export const validateDecisionRecord = validator<DecisionRecord>(
  object<DecisionRecord>({
    schema: oneOf("vennor.decision.v1"),
    decisionId: text,
    requestId: nullable(text),
    rootRequestId: nullable(text),
    revision: int(0, Number.MAX_SAFE_INTEGER),
    supersedesRequestId: nullable(text),
    strategyId: text,
    pluginVersion: text,
    configHash: hash,
    recordedAt: utc,
    availableAt: utc,
    cutoff: block,
    market: nullable(child(validateMarketContext)),
    action: oneOf("hold", "propose-rebalance", "insufficient-data"),
    readyAt: nullable(utc),
    maxMatchWaitMs: nullable(uint),
    intent: nullable(child(validateIntentWire)),
    operatorAuthorization: nullable(artifact),
    fieldProvenance,
    reasons: words,
    evidence: child(validateEvidence),
  }),
  (d, report) => {
    if (d.market && !availableAtBlock(d.market.block, d.cutoff)) {
      report("market-after-cutoff", "market.block");
    }
    if (
      d.action === "hold" &&
      (d.requestId !== null || d.rootRequestId !== null || d.supersedesRequestId !== null)
    ) report("hold-has-request", "requestId");
    if (d.action !== "propose-rebalance" && d.intent !== null) report("unexpected-intent", "intent");
    if (
      d.action === "insufficient-data" &&
      !Object.values(d.fieldProvenance).some((entry) =>
        entry.basis !== "unknown" && entry.artifact && entry.availableAt
      )
    ) report("missing-candidate-provenance", "fieldProvenance");
    if (d.action === "propose-rebalance") {
      for (
        const key of [
          "intent",
          "market",
          "requestId",
          "rootRequestId",
          "readyAt",
          "maxMatchWaitMs",
        ] as const
      ) {
        if (d[key] === null) report("missing-proposal-field", key);
      }
      if (d.intent && d.market && !sameHex(d.intent.poolId, d.market.poolId)) {
        report("intent-pool-mismatch", "intent.poolId");
      }
      if (d.supersedesRequestId !== null && d.supersedesRequestId === d.requestId) {
        report("self-supersession", "supersedesRequestId");
      }
    }
    if (
      d.requestId !== null && d.evidence.input === "operator-authorized-agent" && !d.operatorAuthorization
    ) {
      report("missing-authority", "operatorAuthorization");
    }
    for (const [key, entry] of Object.entries(d.fieldProvenance)) {
      if (entry.basis !== "unknown" && (!entry.artifact || !entry.availableAt)) {
        report("missing-provenance", "fieldProvenance." + key);
      }
      if (
        entry.availableAt && BigInt(Date.parse(entry.availableAt)) > BigInt(d.cutoff.timestamp) * 1000n
      ) {
        report("future-provenance", "fieldProvenance." + key + ".availableAt");
      }
    }
  },
);

// This checks a complete revision set; a single record can also be validated in isolation.
export const validateDecisionRecords = validator<DecisionRecord[]>(
  array(child(validateDecisionRecord)),
  (records, report) => {
    const decisions = new Set<string>();
    const requests = new Map<string, DecisionRecord>();
    for (const [i, d] of records.entries()) {
      if (decisions.has(d.decisionId)) report("duplicate-decision-id", i + ".decisionId");
      decisions.add(d.decisionId);
      if (d.requestId !== null) {
        if (requests.has(d.requestId)) report("duplicate-request-id", i + ".requestId");
        requests.set(d.requestId, d);
      }
    }
    for (const [i, d] of records.entries()) {
      if (d.supersedesRequestId === null) continue;
      const previous = requests.get(d.supersedesRequestId);
      if (!previous || previous.rootRequestId !== d.rootRequestId || previous.revision >= d.revision) {
        report("invalid-revision", i + ".supersedesRequestId");
      }
    }
  },
);

export const validateRFQRecord = validator<RFQRecord>(
  object<RFQRecord>({
    schema: oneOf("vennor.rfq.v1"),
    quoteId: text,
    requestId: text,
    venueId: text,
    chainId: uint,
    clearinghouse: addr,
    poolId: hash,
    intentDigest: hash,
    counterpartyIntentDigest: nullable(hash),
    solver: nullable(addr),
    referencePriceWad: uint,
    scope: oneOf("single-full-input", "paired-residual", "operator-alternative"),
    basis: oneOf("synthetic", "simulated", "indicative", "firm"),
    availableAt: utc,
    expiresAt: utc,
    asOf: block,
    sellToken: addr,
    buyToken: addr,
    sellAmount: uint,
    buyAmountGross: uint,
    explicitFeeQuote: uint,
    includesNetworkCost: bool,
    fundingCheck: oneOf("none", "local-simulation", "chain-snapshot"),
    fundingCheckBlock: nullable(block),
    rawQuote: artifact,
  }),
  (q, report) => {
    if (q.expiresAt <= q.availableAt) report("invalid-quote-window", "expiresAt");
    if (BigInt(q.asOf.timestamp) * 1000n > BigInt(Date.parse(q.availableAt))) {
      report("future-quote-state", "asOf.timestamp");
    }
    if (q.chainId !== q.asOf.chainId) report("chain-mismatch", "asOf.chainId");
    if (q.fundingCheckBlock && q.fundingCheckBlock.chainId !== q.chainId) {
      report("chain-mismatch", "fundingCheckBlock.chainId");
    }
    if (
      q.fundingCheckBlock && BigInt(q.fundingCheckBlock.timestamp) * 1000n > BigInt(Date.parse(q.availableAt))
    ) {
      report("future-funding-state", "fundingCheckBlock.timestamp");
    }
    if (q.fundingCheck === "chain-snapshot" && !q.fundingCheckBlock) {
      report("missing-funding-block", "fundingCheckBlock");
    }
    if (q.fundingCheck === "none" && q.fundingCheckBlock !== null) {
      report("unexpected-funding-block", "fundingCheckBlock");
    }
    if ((q.scope === "paired-residual") !== (q.counterpartyIntentDigest !== null)) {
      report("counterparty-scope", "counterpartyIntentDigest");
    }
    if (q.counterpartyIntentDigest && sameHex(q.intentDigest, q.counterpartyIntentDigest)) {
      report("same-counterparty", "counterpartyIntentDigest");
    }
    if (
      q.scope !== "operator-alternative" && q.basis === "firm" && (!q.solver || q.solver === zeroAddress)
    ) report("missing-solver", "solver");
    if (sameHex(q.sellToken, q.buyToken)) report("identical-tokens", "buyToken");
    if (q.referencePriceWad === "0") report("zero-price", "referencePriceWad");
  },
);

export const validateRFQRecords = validator<RFQRecord[]>(
  array(child(validateRFQRecord)),
  (quotes, report) => {
    if (new Set(quotes.map((q) => q.quoteId)).size !== quotes.length) report("duplicate-quote-id");
  },
);

export const validateLifecycleEvent = validator<LifecycleEvent>(
  object<LifecycleEvent>({
    schema: oneOf("vennor.request-event.v1"),
    eventId: text,
    requestId: text,
    sequence: uint,
    at: utc,
    kind: oneOf(
      "eligible",
      "ineligible",
      "quote-requested",
      "quoted",
      "incompatible",
      "pair-selected",
      "single-selected",
      "signed",
      "submitted",
      "settled",
      "reverted",
      "expired",
      "cancelled",
      "superseded",
      "stale-epoch",
    ),
    mode: nullable(oneOf("paired", "single")),
    counterpartyRequestId: nullable(text),
    txHash: nullable(hash),
    reasonCode: nullable(text),
    artifacts,
  }),
  (e, report) => {
    if (e.kind === "pair-selected" && (e.mode !== "paired" || !e.counterpartyRequestId)) {
      report("invalid-pair-selection", "mode");
    }
    if (e.kind === "single-selected" && e.mode !== "single") report("invalid-single-selection", "mode");
    if (
      e.counterpartyRequestId === e.requestId || (e.mode === "single" && e.counterpartyRequestId)
    ) report("unexpected-counterparty", "counterpartyRequestId");
  },
);

export const validateLifecycleEvents = validator<LifecycleEvent[]>(
  array(child(validateLifecycleEvent)),
  (events, report) => {
    const ids = new Set<string>();
    const sequences = new Map<string, bigint>();
    for (const [i, event] of events.entries()) {
      if (ids.has(event.eventId)) report("duplicate-event-id", i + ".eventId");
      const sequence = BigInt(event.sequence);
      if (sequence <= (sequences.get(event.requestId) ?? -1n)) {
        report(
          "nonmonotonic-sequence",
          i + ".sequence",
        );
      }
      ids.add(event.eventId);
      sequences.set(event.requestId, sequence);
    }
  },
);

export const validateCostLine = validator<CostLine>(
  object<CostLine>({
    kind: oneOf("network", "solver", "delay", "other"),
    amountQuote: rational,
    payer: oneOf("vault", "operator", "solver", "sponsor"),
    representation: oneOf("embedded-in-assets", "additional"),
    basis: oneOf("measured", "executable-quote", "modelled"),
    scope: text,
    artifact,
  }),
  (c, report) => {
    if (c.amountQuote.numerator.startsWith("-")) report("negative-charge", "amountQuote.numerator");
  },
);

export const validateLegComparison = validator<LegComparison>(
  object<LegComparison>({
    requestId: text,
    vault: addr,
    baseline: oneOf("cross-disabled-batch", "single-rfq", "operator-current"),
    initialState: artifact,
    alternativeInputs: artifact,
    alternativeOrder: words,
    evaluationAt: utc,
    markQuoteWad: uint,
    matchedInput: uint,
    residualInput: uint,
    assetsAfterVennor: amounts,
    assetsAfterAlternative: amounts,
    vennorCosts: array(child(validateCostLine)),
    alternativeCosts: array(child(validateCostLine)),
    gasScope: oneOf("call", "transaction", "model"),
    gasAllocationRule: text,
    elapsedWaitMs: uint,
    netGainQuote: nullable(rational),
    missingComponents: words,
    operatorLimitsPassed: bool,
    evidence: child(validateEvidence),
  }),
  (leg, report) => {
    if (leg.markQuoteWad === "0") report("zero-price", "markQuoteWad");
    if (leg.missingComponents.length && leg.netGainQuote !== null) {
      report("incomplete-net-gain", "netGainQuote");
    }
  },
);

export const validateEvaluationRecord = validator<EvaluationRecord>(
  object<EvaluationRecord>({
    schema: oneOf("vennor.evaluation.v1"),
    evaluationId: text,
    requestIds: words,
    selectedMode: oneOf("paired", "single", "not-executed"),
    market: child(validateMarketContext),
    decisionCutoff: block,
    sourceManifest: artifact,
    evaluationConfig: artifact,
    allRequestsDataset: artifact,
    comparisons: array(child(validateLegComparison)),
  }),
  (e, report) => {
    const ids = new Set(e.requestIds);
    if (ids.size !== e.requestIds.length) report("duplicate-request", "requestIds");
    if (
      (e.selectedMode === "single" && ids.size !== 1) || (e.selectedMode === "paired" && ids.size !== 2)
    ) report("wrong-request-count", "requestIds");
    if (!availableAtBlock(e.market.block, e.decisionCutoff)) {
      report("market-after-cutoff", "market.block");
    }
    const vaults = new Map<string, string>();
    const baselines = new Set<string>();
    for (const [i, c] of e.comparisons.entries()) {
      const path = "comparisons[" + i + "]";
      if (!ids.has(c.requestId)) report("unknown-request", path + ".requestId");
      const vault = c.vault.toLowerCase();
      if (vaults.has(c.requestId) && vaults.get(c.requestId) !== vault) {
        report(
          "request-vault-mismatch",
          path + ".vault",
        );
      }
      vaults.set(c.requestId, vault);
      const key = JSON.stringify([c.requestId, c.baseline]);
      if (baselines.has(key)) report("duplicate-comparison", path);
      baselines.add(key);
    }
    if (
      e.selectedMode !== "not-executed" &&
      (vaults.size !== ids.size || new Set(vaults.values()).size !== ids.size)
    ) {
      report("missing-distinct-vaults", "comparisons");
    }
  },
);

export const validateStudyRecord = validator<StudyRecord>(
  object<StudyRecord>({
    schema: oneOf("vennor.study.v1"),
    studyId: text,
    generatedAt: utc,
    sourceManifest: artifact,
    studyConfig: artifact,
    allRequestsDataset: artifact,
    lifecycleDataset: artifact,
    evaluations: array(child(validateEvaluationRecord)),
    summary: artifact,
    missingComponents: words,
  }),
  (s, report) => {
    if (new Set(s.evaluations.map((e) => e.evaluationId)).size !== s.evaluations.length) {
      report("duplicate-evaluation", "evaluations");
    }
  },
);

export const validateOperatorReviewRecord = validator<OperatorReviewRecord>(
  object<OperatorReviewRecord>({
    schema: oneOf("vennor.operator-review.v1"),
    reviewId: text,
    participantRef: text,
    reviewedAt: utc,
    provenance: oneOf("external-operator", "authorized-operator-automation", "project-team"),
    reviewedEvaluationIds: words,
    confirmedFieldPaths: words,
    feedback: artifact,
    authorityEvidence: nullable(artifact),
    furtherEvaluation: oneOf("yes", "no", "conditional", "unanswered"),
    permissionToName: bool,
    permissionToQuote: bool,
  }),
  (r, report) => {
    if (r.provenance === "authorized-operator-automation" && !r.authorityEvidence) {
      report("missing-authority", "authorityEvidence");
    }
    if (new Set(r.reviewedEvaluationIds).size !== r.reviewedEvaluationIds.length) {
      report("duplicate-evaluation", "reviewedEvaluationIds");
    }
  },
);
