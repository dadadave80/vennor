import type { Intent } from "./intent";

export type UInt = string; // /^(0|[1-9][0-9]*)$/; field-specific uint bounds
export type Address = `0x${string}`; // exactly 20 bytes
export type Hash = `0x${string}`; // exactly 32 bytes
export type UTC = string; // RFC3339 UTC, fixed millisecond precision
export type Rational = { numerator: string; denominator: UInt }; // denominator > 0
export type Artifact = { pathOrUri: string; sha256: string };
export type BlockRef = { chainId: UInt; number: UInt; hash: Hash; timestamp: UInt };
export interface MarketContext {
  block: BlockRef;
  poolId: Hash;
  clearinghouse: Address;
  currency0: { address: Address; decimals: number };
  currency1: { address: Address; decimals: number };
  staticFee: number; // v4 millionths: 3000 = 0.3%
  tickSpacing: number;
  hook: Address;
  oracle: Address;
  priceWad: UInt;
  referenceTick: number;
  oracleUpdatedAt: UInt;
  domainName: string;
  domainVersion: string;
}
export type Evidence = {
  execution: "none" | "model" | "local-canonical" | "fork" | "public-testnet" | "live-authorized";
  input: "synthetic" | "inferred-history" | "operator-supplied" | "operator-authorized-agent";
  review: "none" | "internal-agent" | "operator-reviewed" | "external-review";
  artifacts: Artifact[];
};
export interface DecisionRecord {
  schema: "vennor.decision.v1";
  decisionId: string;
  requestId: string | null;
  rootRequestId: string | null;
  revision: number;
  supersedesRequestId: string | null;
  strategyId: string;
  pluginVersion: string;
  configHash: Hash;
  recordedAt: UTC;
  availableAt: UTC;
  cutoff: BlockRef;
  market: MarketContext | null;
  action: "hold" | "propose-rebalance" | "insufficient-data";
  readyAt: UTC | null;
  maxMatchWaitMs: UInt | null;
  intent: Intent | null;
  operatorAuthorization: Artifact | null;
  fieldProvenance: Record<string, {
    basis: "observed" | "inferred" | "operator-confirmed" | "synthetic" | "unknown";
    availableAt: UTC | null;
    artifact: Artifact | null;
  }>;
  reasons: string[];
  evidence: Evidence;
}
export interface RFQRecord {
  schema: "vennor.rfq.v1";
  quoteId: string;
  requestId: string;
  venueId: string;
  chainId: UInt;
  clearinghouse: Address;
  poolId: Hash;
  intentDigest: Hash;
  counterpartyIntentDigest: Hash | null;
  solver: Address | null;
  referencePriceWad: UInt;
  scope: "single-full-input" | "paired-residual" | "operator-alternative";
  basis: "synthetic" | "simulated" | "indicative" | "firm";
  availableAt: UTC;
  expiresAt: UTC;
  asOf: BlockRef;
  sellToken: Address;
  buyToken: Address;
  sellAmount: UInt;
  buyAmountGross: UInt;
  explicitFeeQuote: UInt;
  includesNetworkCost: boolean;
  fundingCheck: "none" | "local-simulation" | "chain-snapshot";
  fundingCheckBlock: BlockRef | null;
  rawQuote: Artifact;
}
export interface LifecycleEvent {
  schema: "vennor.request-event.v1";
  eventId: string;
  requestId: string;
  sequence: UInt;
  at: UTC;
  kind:
    | "eligible"
    | "ineligible"
    | "quote-requested"
    | "quoted"
    | "incompatible"
    | "pair-selected"
    | "single-selected"
    | "signed"
    | "submitted"
    | "settled"
    | "reverted"
    | "expired"
    | "cancelled"
    | "superseded"
    | "stale-epoch";
  mode: "paired" | "single" | null;
  counterpartyRequestId: string | null;
  txHash: Hash | null;
  reasonCode: string | null;
  artifacts: Artifact[];
}
export type CostKind = "network" | "solver" | "delay" | "other";
export interface CostLine {
  kind: CostKind;
  amountQuote: Rational;
  payer: "vault" | "operator" | "solver" | "sponsor";
  representation: "embedded-in-assets" | "additional";
  basis: "measured" | "executable-quote" | "modelled";
  scope: string;
  artifact: Artifact;
}
export interface LegComparison {
  requestId: string;
  vault: Address;
  baseline: "cross-disabled-batch" | "single-rfq" | "operator-current";
  initialState: Artifact;
  alternativeInputs: Artifact;
  alternativeOrder: string[];
  evaluationAt: UTC;
  markQuoteWad: UInt;
  matchedInput: UInt;
  residualInput: UInt;
  assetsAfterVennor: { token0: UInt; token1: UInt };
  assetsAfterAlternative: { token0: UInt; token1: UInt };
  vennorCosts: CostLine[];
  alternativeCosts: CostLine[];
  gasScope: "call" | "transaction" | "model";
  gasAllocationRule: string;
  elapsedWaitMs: UInt;
  netGainQuote: Rational | null;
  missingComponents: string[];
  operatorLimitsPassed: boolean;
  evidence: Evidence;
}
export interface EvaluationRecord {
  schema: "vennor.evaluation.v1";
  evaluationId: string;
  requestIds: string[];
  selectedMode: "paired" | "single" | "not-executed";
  market: MarketContext;
  decisionCutoff: BlockRef;
  sourceManifest: Artifact;
  evaluationConfig: Artifact;
  allRequestsDataset: Artifact;
  comparisons: LegComparison[];
}
export interface StudyRecord {
  schema: "vennor.study.v1";
  studyId: string;
  generatedAt: UTC;
  sourceManifest: Artifact;
  studyConfig: Artifact;
  allRequestsDataset: Artifact;
  lifecycleDataset: Artifact;
  evaluations: EvaluationRecord[];
  summary: Artifact;
  missingComponents: string[];
}
export interface OperatorReviewRecord {
  schema: "vennor.operator-review.v1";
  reviewId: string;
  participantRef: string;
  reviewedAt: UTC;
  provenance: "external-operator" | "authorized-operator-automation" | "project-team";
  reviewedEvaluationIds: string[];
  confirmedFieldPaths: string[];
  feedback: Artifact;
  authorityEvidence: Artifact | null;
  furtherEvaluation: "yes" | "no" | "conditional" | "unanswered";
  permissionToName: boolean;
  permissionToQuote: boolean;
}
