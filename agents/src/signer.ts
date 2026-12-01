import {
  type Address,
  type BlockRef,
  type DecisionRecord,
  encodePolicyHash,
  flowIntentTypedData,
  type Hash,
  hashFlowIntent,
  hashIntent,
  type Intent,
  type IntentDomain,
  intentTypedData,
  isInt24,
  isUint,
  type UInt,
  validateDecisionRecord,
} from "@vennor/sdk";
import { type Hex, zeroHash } from "viem";
import { hashRecord } from "./hash";
import { decide, type StrategyConfig, validateStrategyConfig, type VaultSnapshot } from "./manager";
import type { AgentStore } from "./store";

export interface OperatorGrant {
  id: string;
  action: "authorize-rebalance";
  chainId: UInt;
  clearinghouse: Address;
  vault: Address;
  curator: Address;
  configHash: Hash;
  digest: Hash;
  notBefore: UInt;
  expiresAt: UInt;
  revoked: boolean;
}

/** `Intent` settles through `execute`/`executeSingle`; `FlowIntent` rests the same struct through `openFlow`. */
export type PrimaryType = "Intent" | "FlowIntent";

/** Implementations read an operator-controlled approval record and its current revocation state. */
export interface AuthoritySource {
  resolve(
    decision: DecisionRecord,
    primaryType?: PrimaryType,
  ): Promise<{ config: StrategyConfig; grant: OperatorGrant } | null>;
}
export interface CustodyRequest {
  authorizationId: string;
  grantId: string;
  curator: Address;
  digest: Hash;
  primaryType: PrimaryType;
  typedData: ReturnType<typeof intentTypedData> | ReturnType<typeof flowIntentTypedData>;
}
export interface Custody {
  sign(request: CustodyRequest): Promise<Hex>;
}

type Assets = { token0: UInt; token1: UInt };
export interface PreflightOutcome {
  blockHash: Hash;
  digest: Hash;
  sold: UInt;
  boughtGross: UInt;
  feeQuote: UInt;
  chargedCostQuote: UInt;
  liquidity: UInt;
  assetsAfter: Assets;
  idleAfter: Assets;
}

export interface SignerChain {
  /** Read from the latest verified deployment, with snapshot, digest, used bit and the vault's flow pinned to one
   * block. `onchainDigest` is the clearinghouse's digest for `primaryType`. `openedAt` is the second trading
   * opened, or null where the hook does not expose it. */
  read(
    intent: Intent,
    primaryType?: PrimaryType,
  ): Promise<{
    snapshot: VaultSnapshot;
    onchainDigest: Hash;
    nonceUsed: boolean;
    spotTick: number;
    flow?: { open: boolean; id: Hash };
    openedAt?: bigint | null;
  }>;
  /** Model a complete standalone execution at minimum gross output and maximum explicit fee. */
  preflight(intent: Intent, snapshot: VaultSnapshot): Promise<PreflightOutcome>;
  /** Run the vault's side of `openFlow` at the snapshot block as the clearinghouse calls it; returns its price. */
  preflightFlow?(intent: Intent, snapshot: VaultSnapshot): Promise<{ blockHash: Hash; priceWad: UInt }>;
  /** Simulate `clearinghouse.openFlow` with the curator's FlowIntent signature at the latest verified block. */
  simulateOpenFlow?(
    intent: Intent,
    signature: Hex,
  ): Promise<{ ok: true; flowId: Hash } | { ok: false; reason: string }>;
  verifySignature(curator: Address, digest: Hash, signature: Hex, block: BlockRef): Promise<boolean>;
}

interface SignerServices {
  chain: SignerChain;
  custody: Custody;
  authority: AuthoritySource;
  store: Pick<AgentStore, "beginAuthorization" | "completeAuthorization" | "markUncertain">;
  nowSeconds?: () => bigint | Promise<bigint>;
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
function same(a: string, b: string) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}
const WAD = 10n ** 18n;
const BPS = 10_000n;
const mark = (base: bigint, quote: bigint, price: bigint) => base * price / WAD + quote;

function checkPolicy(
  snapshot: VaultSnapshot,
  intent: Intent,
  config: StrategyConfig,
  spot: number,
  now: bigint,
  resuming = false,
) {
  const { market, policy } = snapshot;
  const blockTime = BigInt(market.block.timestamp);
  const price = BigInt(market.priceWad);
  const observed = BigInt(market.oracleUpdatedAt);
  check(
    same(intent.vault, snapshot.vault) && same(intent.poolId, market.poolId) &&
      same(intent.policyHash, snapshot.policyHash) && same(encodePolicyHash(policy), intent.policyHash) &&
      intent.positionEpoch === snapshot.positionEpoch,
    "vault, policy or epoch changed",
  );
  check(snapshot.phase === "Active" && snapshot.managementPaused === false, "management unavailable");
  check(
    blockTime <= now && BigInt(intent.validAfter) <= blockTime && now <= BigInt(intent.deadline) &&
      BigInt(intent.deadline) <= BigInt(policy.expiry),
    "intent or mandate expired",
  );
  check(
    observed > 0n && observed <= blockTime && now - observed <= BigInt(policy.oracleMaxAge) &&
      blockTime >= BigInt(snapshot.lastRebalanceAt) + BigInt(policy.minRebalanceInterval),
    "stale reference or cooldown",
  );
  check(
    BigInt(intent.minPriceWad) <= price && price <= BigInt(intent.maxPriceWad) &&
      isInt24(spot) && Math.abs(spot - market.referenceTick) <= policy.maxSpotDeviation,
    "reference band",
  );
  const width = intent.upper - intent.lower;
  check(
    intent.lower >= -887272 && intent.upper <= 887272 && intent.lower % market.tickSpacing === 0 &&
      intent.upper % market.tickSpacing === 0 && width >= policy.minWidth && width <= policy.maxWidth &&
      Math.abs(intent.lower + intent.upper - 2 * market.referenceTick) <= 2 * policy.maxCenterDeviation,
    "range policy",
  );
  const value = mark(BigInt(snapshot.assets.token0), BigInt(snapshot.assets.token1), price);
  const cap = BigInt(intent.maxActionCostQuote);
  const fee = BigInt(intent.maxExplicitFeeQuote);
  check(
    cap <= value * BigInt(policy.maxActionCostBps) / BPS && cap <= BigInt(snapshot.remainingBudgetQuote) &&
      cap <= BigInt(config.maxActionCostQuote) && fee <= cap && fee <= BigInt(config.maxExplicitFeeQuote),
    "spending authority exceeded",
  );
  // Fills have already moved part of a resumed leg; the clearinghouse settles only what flow left.
  check(
    BigInt(intent.minLiquidity) >= BigInt(config.minLiquidity) &&
      (resuming || BigInt(intent.sellAmount) <=
          BigInt(intent.sellToken0 ? snapshot.assets.token0 : snapshot.assets.token1)),
    "insufficient inventory or liquidity bound",
  );
}

function checkOutcome(snapshot: VaultSnapshot, intent: Intent, digest: Hash, outcome: PreflightOutcome) {
  const { assetsAfter, idleAfter } = outcome;
  check(
    same(outcome.blockHash, snapshot.market.block.hash) && same(outcome.digest, digest),
    "preflight scope",
  );
  check(
    [
      outcome.sold,
      outcome.boughtGross,
      outcome.feeQuote,
      outcome.chargedCostQuote,
      assetsAfter.token0,
      assetsAfter.token1,
      idleAfter.token0,
      idleAfter.token1,
    ].every((n) => isUint(n)) &&
      isUint(outcome.liquidity, 128),
    "invalid preflight quantities",
  );
  const sold = BigInt(outcome.sold), bought = BigInt(outcome.boughtGross), fee = BigInt(outcome.feeQuote);
  check(
    outcome.sold === intent.sellAmount && outcome.boughtGross === intent.minBuyAmount &&
      outcome.feeQuote === intent.maxExplicitFeeQuote && (sold === 0n) === (bought === 0n),
    "unsigned fill differs",
  );
  const base = BigInt(assetsAfter.token0), quote = BigInt(assetsAfter.token1);
  const before0 = BigInt(snapshot.assets.token0), before1 = BigInt(snapshot.assets.token1);
  const uninstalled0 = before0 + (intent.sellToken0 ? -sold : bought);
  const uninstalled1 = before1 + (intent.sellToken0 ? bought : -sold) - fee;
  // One native mint rounds up, and its immediately redeemable principal rounds down.
  check(
    uninstalled0 >= base && uninstalled0 - base <= 1n && uninstalled1 >= quote && uninstalled1 - quote <= 1n,
    "post-trade token reconciliation",
  );
  const price = BigInt(snapshot.market.priceWad);
  const baseValue = mark(base, 0n, price), value = baseValue + quote;
  const idle0 = BigInt(idleAfter.token0), idle1 = BigInt(idleAfter.token1);
  const policy = snapshot.policy;
  check(
    value > 0n && idle0 <= base && idle1 <= quote && BigInt(outcome.liquidity) > 0n &&
      BigInt(outcome.liquidity) >= BigInt(intent.minLiquidity) &&
      mark(idle0, idle1, price) * BPS <= value * BigInt(policy.maxIdleBps) &&
      baseValue * BPS >= value * BigInt(policy.minBaseValueBps) &&
      baseValue * BPS <= value * BigInt(policy.maxBaseValueBps),
    "projected inventory or liquidity",
  );
  const soldValue = intent.sellToken0 ? (sold * price + WAD - 1n) / WAD : sold;
  const boughtValue = intent.sellToken0 ? bought : bought * price / WAD;
  const fillCost = fee + (soldValue > boughtValue ? soldValue - boughtValue : 0n);
  const loss = mark(before0, before1, price) - value;
  const charge = loss > fillCost ? loss : fillCost;
  check(
    loss <= fillCost + BigInt(policy.roundingToleranceQuote) && charge === BigInt(outcome.chargedCostQuote) &&
      charge <= BigInt(intent.maxActionCostQuote),
    "projected cost exceeds authorized bounds",
  );
}

export interface SignerBoundary {
  authorize(decision: DecisionRecord, snapshot: VaultSnapshot, primaryType?: PrimaryType): Promise<{
    digest: Hash;
    signature: Hex;
    authorizationId: string;
    primaryType: PrimaryType;
  }>;
}

export class BoundedSigner implements SignerBoundary {
  constructor(private readonly services: SignerServices) {}

  /**
   * `Intent` signs a fresh settlement, or, for a decision already signed as `FlowIntent`, the resume of its flow
   * while that flow is open on chain (spec 3.3). `FlowIntent` rests the decision's order; the route is fixed then.
   */
  async authorize(submitted: DecisionRecord, suppliedSnapshot: VaultSnapshot, primaryType: PrimaryType = "Intent") {
    const { chain, authority, store, custody } = this.services;
    check(primaryType === "Intent" || primaryType === "FlowIntent", "unknown primary type");
    const submittedHash = hashRecord(submitted);
    const snapshotHash = hashRecord(suppliedSnapshot);
    const decision = structuredClone(submitted);
    const snapshot = structuredClone(suppliedSnapshot);
    const checked = validateDecisionRecord(decision);
    check(
      checked.ok && decision.action === "propose-rebalance" && decision.intent,
      "invalid or non-proposal decision",
    );
    check(
      decision.evidence.input === "operator-authorized-agent" ||
        decision.evidence.input === "operator-supplied",
      "operator evidence required",
    );
    const intent = decision.intent;
    const market = snapshot.market;
    check(
      market.domainName === "VennorClearinghouse" && market.domainVersion === "1",
      "wrong deployment domain",
    );
    const domain: IntentDomain = {
      name: market.domainName,
      version: market.domainVersion,
      chainId: BigInt(market.block.chainId),
      verifyingContract: market.clearinghouse,
    };
    const resting = primaryType === "FlowIntent";
    const typedData = resting ? flowIntentTypedData(intent, domain) : intentTypedData(intent, domain);
    const intentDigest = hashIntent(intent, domain), flowId = hashFlowIntent(intent, domain);
    const digest = resting ? flowId : intentDigest;

    const recheck = async () => {
      const [read, approval] = await Promise.all([
        chain.read(intent, primaryType),
        authority.resolve(decision, primaryType),
      ]);
      // The outside price is operator input, not chain state: the live read carries the one the decision used.
      const live = snapshot.outside ? { ...read, snapshot: { ...read.snapshot, outside: snapshot.outside } } : read;
      const now = await (this.services.nowSeconds?.() ?? BigInt(Math.floor(Date.now() / 1000)));
      const flow = live.flow ?? { open: false, id: zeroHash };
      // The nonce was spent by this intent's openFlow and its flow still rests: only a resume can settle it.
      const resuming = !resting && live.nonceUsed === true && flow.open === true && same(flow.id, flowId);
      check(
        approval && (live.nonceUsed === false || resuming) && same(live.onchainDigest, digest) &&
          hashRecord(live.snapshot) === snapshotHash,
        "stale snapshot, used nonce or missing approval",
      );
      check(flow.open === false || resuming, "another flow is open on the vault");
      const config = validateStrategyConfig(approval.config);
      // A resume answers chain state that moved since the decision; the decision is the one stored as FlowIntent.
      check(
        config.ok && same(config.value.configHash, decision.configHash) &&
          (resuming || hashRecord(decide(live.snapshot, config.value, intent.nonce)) === submittedHash),
        "approved strategy decision mismatch",
      );
      const grant = approval.grant;
      check(
        typeof grant.id === "string" && grant.id.length > 0 && grant.revoked === false &&
          grant.action === "authorize-rebalance" && grant.chainId === market.block.chainId &&
          same(grant.vault, snapshot.vault) && same(grant.curator, snapshot.curator) &&
          same(grant.clearinghouse, domain.verifyingContract) &&
          same(grant.configHash, config.value.configHash) &&
          same(grant.digest, digest) && isUint(grant.notBefore, 64) && isUint(grant.expiresAt, 64) &&
          BigInt(grant.notBefore) <= now && now <= BigInt(grant.expiresAt) &&
          BigInt(intent.deadline) <= BigInt(grant.expiresAt),
        "grant invalid, expired or revoked",
      );
      checkPolicy(live.snapshot, intent, config.value, live.spotTick, now, resuming);
      const pinned = live.snapshot.market;
      if (resting && same(pinned.oracle, pinned.hook) && live.openedAt !== undefined && live.openedAt !== null) {
        check(BigInt(intent.validAfter) > live.openedAt, "flow intent valid before the pool's opening");
      }
      return { fingerprint: hashRecord({ grant, resuming }), id: grant.id, resuming };
    };
    const approval = await recheck();
    // The native preview models a fresh execution, so a resume relies on the router's settlement simulation.
    if (!approval.resuming) checkOutcome(snapshot, intent, intentDigest, await chain.preflight(intent, snapshot));
    if (resting) {
      check(chain.preflightFlow && chain.simulateOpenFlow, "flow preflight unavailable");
      const opened = await chain.preflightFlow(intent, snapshot);
      check(
        same(opened.blockHash, market.block.hash) && isUint(opened.priceWad) &&
          BigInt(intent.minPriceWad) <= BigInt(opened.priceWad) &&
          BigInt(opened.priceWad) <= BigInt(intent.maxPriceWad),
        "flow open preflight",
      );
    }
    check((await recheck()).fingerprint === approval.fingerprint, "approval changed before custody");
    const reservation = store.beginAuthorization(
      decision,
      decision.configHash,
      digest,
      snapshot.curator,
      primaryType,
      approval.resuming ? flowId : undefined,
    );
    const { authorizationId } = reservation;
    try {
      let signature: Hex;
      if (reservation.kind === "signed") signature = reservation.signature;
      else {
        signature = await custody.sign({
          authorizationId,
          grantId: approval.id,
          curator: snapshot.curator,
          digest,
          primaryType,
          typedData,
        });
      }
      check(
        typeof signature === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(signature) &&
          await chain.verifySignature(snapshot.curator, digest, signature, market.block),
        "curator signature verification failed",
      );
      check((await recheck()).fingerprint === approval.fingerprint, "approval changed before release");
      if (resting) {
        const simulated = await chain.simulateOpenFlow!(intent, signature);
        check(
          simulated.ok && same(simulated.flowId, flowId),
          "flow open simulation failed: " + (simulated.ok ? "flow id" : simulated.reason),
        );
      }
      if (reservation.kind === "sign") store.completeAuthorization(authorizationId, signature);
      return { digest, signature, authorizationId, primaryType };
    } catch (error) {
      if (reservation.kind === "sign") store.markUncertain(authorizationId);
      throw error;
    }
  }
}
