import {
  type Address,
  type BlockRef,
  type DecisionRecord,
  encodePolicyHash,
  type Hash,
  hashIntent,
  type Intent,
  type IntentDomain,
  intentTypedData,
  isInt24,
  isUint,
  type UInt,
  validateDecisionRecord,
} from "@vennor/sdk";
import type { Hex } from "viem";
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

/** Implementations read an operator-controlled approval record and its current revocation state. */
export interface AuthoritySource {
  resolve(decision: DecisionRecord): Promise<{ config: StrategyConfig; grant: OperatorGrant } | null>;
}
export interface CustodyRequest {
  authorizationId: string;
  grantId: string;
  curator: Address;
  digest: Hash;
  typedData: ReturnType<typeof intentTypedData>;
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
  /** Read from the latest verified deployment, with snapshot, digest and used bit pinned to one block. */
  read(
    intent: Intent,
  ): Promise<{ snapshot: VaultSnapshot; onchainDigest: Hash; nonceUsed: boolean; spotTick: number }>;
  /** Model a complete standalone execution at minimum gross output and maximum explicit fee. */
  preflight(intent: Intent, snapshot: VaultSnapshot): Promise<PreflightOutcome>;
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
  check(
    BigInt(intent.minLiquidity) >= BigInt(config.minLiquidity) &&
      BigInt(intent.sellAmount) <=
        BigInt(intent.sellToken0 ? snapshot.assets.token0 : snapshot.assets.token1),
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
  authorize(decision: DecisionRecord, snapshot: VaultSnapshot): Promise<{
    digest: Hash;
    signature: Hex;
    authorizationId: string;
  }>;
}

export class BoundedSigner implements SignerBoundary {
  constructor(private readonly services: SignerServices) {}

  async authorize(submitted: DecisionRecord, suppliedSnapshot: VaultSnapshot) {
    const { chain, authority, store, custody } = this.services;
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
    const typedData = intentTypedData(intent, domain);
    const digest = hashIntent(intent, domain);

    const recheck = async () => {
      const [live, approval] = await Promise.all([chain.read(intent), authority.resolve(decision)]);
      const now = await (this.services.nowSeconds?.() ?? BigInt(Math.floor(Date.now() / 1000)));
      check(
        approval && live.nonceUsed === false && same(live.onchainDigest, digest) &&
          hashRecord(live.snapshot) === snapshotHash,
        "stale snapshot, used nonce or missing approval",
      );
      const config = validateStrategyConfig(approval.config);
      check(
        config.ok && same(config.value.configHash, decision.configHash) &&
          hashRecord(decide(live.snapshot, config.value, intent.nonce)) === submittedHash,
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
      checkPolicy(live.snapshot, intent, config.value, live.spotTick, now);
      return { fingerprint: hashRecord(grant), id: grant.id };
    };
    const approval = await recheck();
    checkOutcome(snapshot, intent, digest, await chain.preflight(intent, snapshot));
    check((await recheck()).fingerprint === approval.fingerprint, "approval changed before custody");
    const reservation = store.beginAuthorization(decision, decision.configHash, digest, snapshot.curator);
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
          typedData,
        });
      }
      check(
        typeof signature === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(signature) &&
          await chain.verifySignature(snapshot.curator, digest, signature, market.block),
        "curator signature verification failed",
      );
      check((await recheck()).fingerprint === approval.fingerprint, "approval changed before release");
      if (reservation.kind === "sign") store.completeAuthorization(authorizationId, signature);
      return { digest, signature, authorizationId };
    } catch (error) {
      if (reservation.kind === "sign") store.markUncertain(authorizationId);
      throw error;
    }
  }
}
