import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, keccak256, parseAbiParameters } from "viem";
import {
  validateCostLine,
  validateDecisionRecord,
  validateDecisionRecords,
  validateEvaluationRecord,
  validateEvidence,
  validateLegComparison,
  validateLifecycleEvents,
  validateMarketContext,
  validateOperatorReviewRecord,
  validateRFQRecord,
  validateRFQRecords,
  validateStudyRecord,
} from "../src/records";

const address = (n: number) => ("0x" + n.toString(16).padStart(40, "0")) as `0x${string}`;
const hash = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as `0x${string}`;
const artifact = { pathOrUri: "sources/quote.json", sha256: "a".repeat(64) };
const block = { chainId: "31337", number: "1", timestamp: "1800000000", hash: hash(1) };
const utc = "2027-01-15T08:00:00.000Z";
const evidence = {
  execution: "local-canonical",
  input: "synthetic",
  review: "none",
  artifacts: [artifact],
};
const quote = {
  schema: "vennor.rfq.v1",
  quoteId: "q",
  requestId: "r",
  venueId: "v",
  chainId: "31337",
  clearinghouse: address(3),
  poolId: hash(4),
  intentDigest: hash(5),
  counterpartyIntentDigest: null,
  solver: address(6),
  referencePriceWad: "2000000000",
  scope: "single-full-input",
  basis: "firm",
  availableAt: utc,
  expiresAt: "2027-01-15T08:00:02.000Z",
  asOf: block,
  sellToken: address(1),
  buyToken: address(2),
  sellAmount: "1000000000000000000",
  buyAmountGross: "2000000000",
  explicitFeeQuote: "0",
  includesNetworkCost: false,
  fundingCheck: "chain-snapshot",
  fundingCheckBlock: block,
  rawQuote: artifact,
};
const event = {
  schema: "vennor.request-event.v1",
  eventId: "a",
  requestId: "r",
  sequence: "1",
  at: utc,
  kind: "eligible",
  mode: null,
  counterpartyRequestId: null,
  txHash: null,
  reasonCode: null,
  artifacts: [artifact],
};

describe("strict Vennor records", () => {
  test("preserves evidence dimensions and rejects misplaced fields", () => {
    expect(validateEvidence(evidence).ok).toBe(true);
    expect(validateEvidence({ ...evidence, execution: "operator-reviewed" }).ok).toBe(false);
    expect(validateEvidence({ ...evidence, artifacts: [{ ...artifact, signature: "secret" }] }).ok).toBe(
      false,
    );
  });
  test("binds RFQs to chain, counterparty scope, time and exact unsigned amounts", () => {
    expect(validateRFQRecord(quote).ok).toBe(true);
    expect(validateRFQRecord({ ...quote, scope: "operator-alternative", solver: null }).ok).toBe(true);
    for (
      const change of [
        { chainId: "1" },
        { counterpartyIntentDigest: hash(9) },
        { scope: "paired-residual" },
        { expiresAt: utc },
        { expiresAt: "2027-02-30T08:00:02.000Z" },
        { sellAmount: "01" },
        { buyAmountGross: 12 },
        { sellAmount: (1n << 256n).toString() },
        { fundingCheckBlock: null },
        { fundingCheckBlock: { ...block, timestamp: "1800000001" } },
        { solver: null },
      ]
    ) {
      expect(validateRFQRecord({ ...quote, ...change }).ok).toBe(false);
    }
  });
  test("monotonic event sequences belong to each request, IDs to the whole stream", () => {
    expect(validateLifecycleEvents([event, { ...event, eventId: "b", requestId: "s" }]).ok).toBe(true);
    expect(validateLifecycleEvents([event, { ...event, eventId: "b" }]).ok).toBe(false);
    expect(validateLifecycleEvents([event, { ...event, sequence: "2" }]).ok).toBe(false);
  });
});

const market = {
  block,
  poolId: "0x667a4a54c760606d6a8c32341255f11c28ea437bcc715057d5fa9afd543a17a9",
  clearinghouse: address(3),
  currency0: { address: address(1), decimals: 18 },
  currency1: { address: address(2), decimals: 6 },
  staticFee: 3000,
  tickSpacing: 60,
  hook: address(0x2ac8),
  oracle: address(4),
  priceWad: "2000000000",
  referenceTick: -200312,
  oracleUpdatedAt: block.timestamp,
  domainName: "VennorClearinghouse",
  domainVersion: "1",
};
const intent = {
  vault: address(7),
  poolId: market.poolId,
  policyHash: hash(8),
  positionEpoch: "1",
  nonce: "1",
  validAfter: "1800000000",
  deadline: "1800000060",
  lower: -201000,
  upper: -200040,
  sellToken0: true,
  sellAmount: "1000000000000000000",
  minBuyAmount: "1990000000",
  minLiquidity: "1",
  maxActionCostQuote: "10000000",
  maxExplicitFeeQuote: "5",
  minPriceWad: "1",
  maxPriceWad: "3000000000",
};
const decision = {
  schema: "vennor.decision.v1",
  decisionId: "d",
  requestId: "r",
  rootRequestId: "root",
  revision: 0,
  supersedesRequestId: null,
  strategyId: "recenter",
  pluginVersion: "1",
  configHash: hash(12),
  recordedAt: utc,
  availableAt: utc,
  cutoff: block,
  market,
  action: "propose-rebalance",
  readyAt: utc,
  maxMatchWaitMs: "10000",
  intent,
  operatorAuthorization: null,
  fieldProvenance: { reference: { basis: "synthetic", availableAt: utc, artifact } },
  reasons: ["range drift"],
  evidence,
};
const cost = {
  kind: "network",
  amountQuote: { numerator: "2", denominator: "3" },
  payer: "vault",
  representation: "additional",
  basis: "modelled",
  scope: "one leg",
  artifact,
};
const leg = {
  requestId: "r",
  vault: address(7),
  baseline: "single-rfq",
  initialState: artifact,
  alternativeInputs: artifact,
  alternativeOrder: ["single"],
  evaluationAt: utc,
  markQuoteWad: market.priceWad,
  matchedInput: "0",
  residualInput: "10",
  assetsAfterVennor: { token0: "1", token1: "2" },
  assetsAfterAlternative: { token0: "1", token1: "3" },
  vennorCosts: [cost],
  alternativeCosts: [],
  gasScope: "model",
  gasAllocationRule: "paid by operator",
  elapsedWaitMs: "0",
  netGainQuote: { numerator: "-5", denominator: "3" },
  missingComponents: [],
  operatorLimitsPassed: true,
  evidence,
};
const evaluation = {
  schema: "vennor.evaluation.v1",
  evaluationId: "eval",
  requestIds: ["r"],
  selectedMode: "single",
  market,
  decisionCutoff: block,
  sourceManifest: artifact,
  evaluationConfig: artifact,
  allRequestsDataset: artifact,
  comparisons: [leg],
};
const study = {
  schema: "vennor.study.v1",
  studyId: "study",
  generatedAt: utc,
  sourceManifest: artifact,
  studyConfig: artifact,
  allRequestsDataset: artifact,
  lifecycleDataset: artifact,
  evaluations: [evaluation],
  summary: artifact,
  missingComponents: [],
};
const review = {
  schema: "vennor.operator-review.v1",
  reviewId: "review",
  participantRef: "unknown",
  reviewedAt: utc,
  provenance: "external-operator",
  reviewedEvaluationIds: ["eval"],
  confirmedFieldPaths: [],
  feedback: artifact,
  authorityEvidence: null,
  furtherEvaluation: "unanswered",
  permissionToName: false,
  permissionToQuote: false,
};

test("checks the actual pool key, exact fee type, domain and observation time", () => {
  expect(validateMarketContext(market).ok).toBe(true);
  for (
    const change of [
      { poolId: hash(0) },
      { staticFee: 3001 },
      { staticFee: 8388608 },
      { hook: address(2) },
      { domainVersion: "2" },
      { oracleUpdatedAt: "1800000001" },
      { referenceTick: 887272 },
      { currency1: market.currency0 },
    ]
  ) {
    expect(validateMarketContext({ ...market, ...change }).ok).toBe(false);
  }
});

test("market records accept the current and the frozen legacy hook mask, and no other", () => {
  const at = (hook: `0x${string}`) => ({
    ...market,
    hook,
    poolId: keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
      market.currency0.address,
      market.currency1.address,
      market.staticFee,
      market.tickSpacing,
      hook,
    ])),
  });
  expect(at(address(0x2a00)).poolId).toBe("0x661275d05997a01f973a8036994a49de65fad2f6d13cfa6ae62a8623c04f5731");
  expect(validateMarketContext(at(address(0x2ac8))).ok).toBe(true);
  expect(validateMarketContext(at(address(0x2a00))).ok).toBe(true);
  expect(validateMarketContext(at(address(0x2a08)))).toEqual({
    ok: false,
    errors: [{ code: "hook-permissions", path: "$.hook" }],
  });
});

test("maintains distinct hold, unavailable candidate and complete proposal records at cutoff", () => {
  expect(validateDecisionRecord(decision).ok).toBe(true);
  const hold = { ...decision, action: "hold", requestId: null, rootRequestId: null, intent: null };
  expect(validateDecisionRecord(hold).ok).toBe(true);
  expect(validateDecisionRecord({ ...hold, requestId: "r" }).ok).toBe(false);
  expect(
    validateDecisionRecord({ ...decision, action: "insufficient-data", intent: null, market: null }).ok,
  ).toBe(true);
  for (
    const change of [
      { intent: null },
      { market: null },
      { fieldProvenance: {} },
      {
        fieldProvenance: {
          reference: { basis: "observed", artifact, availableAt: "2027-01-15T08:00:00.001Z" },
        },
      },
      { evidence: { ...evidence, input: "operator-authorized-agent" } },
      { market: { ...market, block: { ...block, hash: hash(8) } } },
    ]
  ) {
    expect(validateDecisionRecord({ ...decision, ...change }).ok).toBe(false);
  }
  const unknownIntent = validateDecisionRecord({
    ...decision,
    intent: { ...intent, signature: "0xdead" },
  });
  expect(unknownIntent.ok).toBe(false);
  if (!unknownIntent.ok) expect(unknownIntent.errors[0]?.path).toContain("intent.signature");
});

test("preserves request roots and rejects duplicate dataset identifiers", () => {
  const revision = {
    ...decision,
    requestId: "r2",
    decisionId: "d2",
    revision: 1,
    supersedesRequestId: "r",
  };
  expect(validateDecisionRecords([decision, revision]).ok).toBe(true);
  expect(validateDecisionRecords([decision, { ...revision, rootRequestId: "other" }]).ok).toBe(false);
  expect(validateDecisionRecords([decision, decision]).ok).toBe(false);
  expect(validateRFQRecords([quote, quote]).ok).toBe(false);
});

test("keeps signed losses distinct from unsigned costs and incomplete comparisons", () => {
  expect(validateCostLine(cost).ok).toBe(true);
  expect(validateLegComparison(leg).ok).toBe(true);
  for (
    const amountQuote of [{ numerator: "-1", denominator: "1" }, { numerator: "1", denominator: "0" }, {
      numerator: "-0",
      denominator: "2",
    }]
  ) {
    expect(validateCostLine({ ...cost, amountQuote }).ok).toBe(false);
  }
  expect(validateLegComparison({ ...leg, missingComponents: ["network"] }).ok).toBe(false);
  expect(validateLegComparison({ ...leg, missingComponents: ["network"], netGainQuote: null }).ok).toBe(
    true,
  );
});

test("checks paired identities across multiple alternatives and study references", () => {
  const paired = {
    ...evaluation,
    selectedMode: "paired",
    requestIds: ["r", "s"],
    comparisons: [leg, { ...leg, baseline: "cross-disabled-batch" }, {
      ...leg,
      requestId: "s",
      vault: address(9),
    }],
  };
  expect(validateEvaluationRecord(evaluation).ok).toBe(true);
  expect(validateEvaluationRecord(paired).ok).toBe(true);
  expect(validateEvaluationRecord({ ...paired, comparisons: [leg, { ...leg, requestId: "s" }] }).ok)
    .toBe(false);
  expect(validateEvaluationRecord({ ...paired, requestIds: ["r", "r"] }).ok).toBe(false);
  expect(validateEvaluationRecord({ ...paired, comparisons: [leg, leg] }).ok).toBe(false);
  expect(validateStudyRecord(study).ok).toBe(true);
  expect(validateStudyRecord({ ...study, evaluations: [evaluation, evaluation] }).ok).toBe(false);
});

test("preserves external review permissions and requires evidence of automated authority", () => {
  expect(validateOperatorReviewRecord(review).ok).toBe(true);
  expect(validateOperatorReviewRecord({ ...review, provenance: "authorized-operator-automation" }).ok)
    .toBe(false);
  expect(validateOperatorReviewRecord({ ...review, permissionToQuote: "false" }).ok).toBe(false);
  expect(
    validateOperatorReviewRecord({
      ...review,
      provenance: "authorized-operator-automation",
      authorityEvidence: artifact,
    }).ok,
  ).toBe(true);
});

test("retains a sourced observation when a candidate cannot produce an intent", () => {
  const insufficient = { ...decision, action: "insufficient-data", intent: null, market: null };
  const observation = { basis: "observed", artifact, availableAt: utc };
  expect(validateDecisionRecord({ ...insufficient, fieldProvenance: { candidate: observation } }).ok)
    .toBe(true);
  expect(
    validateDecisionRecord({
      ...insufficient,
      fieldProvenance: { candidate: { basis: "unknown", artifact: null, availableAt: null } },
    }).ok,
  ).toBe(false);
  expect(
    validateDecisionRecord({
      ...decision,
      evidence: { ...evidence, input: "operator-authorized-agent" },
      operatorAuthorization: artifact,
    }).ok,
  ).toBe(true);
  const duplicateRequest = validateDecisionRecords([decision, { ...decision, decisionId: "fresh" }]);
  expect(duplicateRequest.ok).toBe(false);
  if (!duplicateRequest.ok) {
    expect(duplicateRequest.errors.some((e) => e.code === "duplicate-request-id")).toBe(true);
  }
});
