import {
  type BlockRef,
  type DecisionRecord,
  encodePolicyHash,
  type Hash,
  type Intent,
  isHash,
  isUint,
  type MarketContext,
  type RFQRecord,
  type UTC,
  validateDecisionRecord,
  validateMarketContext,
} from "@vennor/sdk";
import { hashRecord } from "./hash";
import type { VaultSnapshot } from "./manager";
import { qualifyAlternative, qualifyQuote } from "./rfq";

export type ExecutionChoice =
  | { kind: "paired"; requestIds: [string, string]; quoteIds: string[] }
  | { kind: "single"; requestIds: [string]; quoteIds: string[] }
  | { kind: "wait"; reconsiderAt: UTC }
  | { kind: "reject"; reasonCode: string };

export interface QueueLimits {
  /** Signed quote atoms. A negative floor explicitly allows a modelled loss on this leg. */
  minPairGainQuote: string;
  maxAllInCostQuote: string;
  requiredAlternativeVenues: string[];
}
export interface QueueRules {
  priority: "ready-at-then-request-id";
  modelDigest: Hash;
  maxMatchWaitMs: string;
  submissionMarginMs: string;
  byConfig: Record<string, QueueLimits>;
}
export interface QueueRoute {
  quoteIds: string[];
  quoteHashes: Hash[];
  blockHash: Hash;
  modelDigest: Hash;
  availableAt: UTC;
  executable: boolean;
  /** Incremental quote atoms borne by each operator beyond the RFQ's embedded trade cost. */
  legs: Record<string, { networkQuote: string | null; delayQuote: string | null; otherQuote: string | null }>;
}
export interface QueuePolicy {
  rules: QueueRules;
  configHash: Hash;
  block: BlockRef;
  /** `flowOpen`: the nonce was spent by `openFlow` and this intent's flow is open, so it can resume.
   * `flowForeign`: another intent's flow is open on the vault, so this one cannot settle. */
  states: Record<string, { snapshot: VaultSnapshot; nonceUsed: boolean; flowOpen?: boolean; flowForeign?: boolean }>;
  routes: QueueRoute[];
}
type Request = DecisionRecord & {
  intent: Intent;
  market: MarketContext;
  requestId: string;
  readyAt: UTC;
  maxMatchWaitMs: string;
};
type Candidate = {
  request: Request;
  snapshot: VaultSnapshot;
  limits: QueueLimits;
  waitUntil: bigint;
  resume: boolean;
};
function signedGain(value: unknown) {
  if (typeof value !== "string" || value.length > 79 || !/^(0|-?[1-9][0-9]*)$/.test(value)) return false;
  const n = BigInt(value);
  return n >= -(1n << 255n) && n < (1n << 255n);
}
const WAD = 10n ** 18n;
const lex = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const min = (a: bigint, b: bigint) => a < b ? a : b;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const routeKey = (ids: string[]) => JSON.stringify([...ids].sort(lex));
function millis(date: string) {
  const time = Date.parse(date);
  if (!Number.isSafeInteger(time) || new Date(time).toISOString() !== date || date.length !== 24) {
    throw Error("invalid-time");
  }
  return BigInt(time);
}
function stateError(
  r: Request,
  s: VaultSnapshot,
  state: QueuePolicy["states"][string],
  b: BlockRef,
  now: bigint,
  margin: bigint,
) {
  const used = state.nonceUsed;
  const { market, policy } = s, i = r.intent;
  if (
    !validateMarketContext(market).ok || hashRecord(b) !== hashRecord(market.block) ||
    r.cutoff.chainId !== b.chainId || BigInt(r.cutoff.number) > BigInt(b.number) ||
    BigInt(r.cutoff.timestamp) > BigInt(b.timestamp) ||
    (r.cutoff.number === b.number && !same(r.cutoff.hash, b.hash)) ||
    !same(market.clearinghouse, r.market.clearinghouse) ||
    !same(market.poolId, i.poolId) || !same(s.vault, i.vault) || !same(s.policyHash, i.policyHash) ||
    !same(encodePolicyHash(policy), i.policyHash)
  ) return "state-binding";
  if (used !== false && state.flowOpen !== true) return "nonce-consumed";
  if (state.flowForeign === true) return "flow-active";
  if (s.phase !== "Active" || s.managementPaused !== false) return "management-unavailable";
  if (s.positionEpoch !== i.positionEpoch) return "stale-epoch";
  const price = BigInt(market.priceWad), blockTime = BigInt(b.timestamp);
  if (now + margin > min(BigInt(policy.expiry), BigInt(i.deadline)) * 1000n) {
    return "submission-window-closed";
  }
  if (
    BigInt(i.validAfter) > blockTime ||
    blockTime < BigInt(s.lastRebalanceAt) + BigInt(policy.minRebalanceInterval)
  ) {
    return "not-yet-executable";
  }
  if (
    market.oracleUpdatedAt === "0" ||
    now > 1000n * (BigInt(market.oracleUpdatedAt) + BigInt(policy.oracleMaxAge))
  ) return "stale-reference";
  if (price < BigInt(i.minPriceWad) || price > BigInt(i.maxPriceWad)) return "reference-outside-band";
  return null;
}

function select(
  requests: DecisionRecord[],
  quotes: RFQRecord[],
  now: UTC,
  policy: QueuePolicy,
  standalone: boolean,
): { choice: ExecutionChoice; reasons: string[]; fallbackRequestId?: string } {
  const reasons = new Set<string>();
  const result = (choice: ExecutionChoice) => ({ choice, reasons: [...reasons].sort(lex) });
  const reject = (reasonCode: string) => {
    reasons.add(reasonCode);
    return result({ kind: "reject", reasonCode });
  };
  try {
    const t = millis(now), { rules, block } = policy;
    if (
      hashRecord(rules) !== policy.configHash || !isHash(rules.modelDigest) ||
      rules.priority !== "ready-at-then-request-id" ||
      !isUint(rules.maxMatchWaitMs, 64) || !isUint(rules.submissionMarginMs, 64) ||
      rules.submissionMarginMs === "0" ||
      !isUint(block.timestamp, 64) || BigInt(block.timestamp) * 1000n > t
    ) return reject("invalid-queue-policy");
    const margin = BigInt(rules.submissionMarginMs);
    const candidates: Candidate[] = [];
    let future: bigint | undefined;
    const known = new Map<string, Request>();
    let invalidatedPeer = false;
    for (const r of requests) {
      if (!validateDecisionRecord(r).ok) return reject("invalid-decision");
      if (
        r.action !== "propose-rebalance" || !r.requestId || !r.intent || !r.readyAt || !r.market ||
        millis(r.availableAt) > t || millis(r.recordedAt) > t
      ) continue;
      if (known.has(r.requestId)) return reject("duplicate-request-id");
      known.set(r.requestId, r as Request);
    }
    const superseded = new Set<string>();
    for (const entry of known.values()) {
      const previous = entry.supersedesRequestId && known.get(entry.supersedesRequestId);
      if (!previous) continue;
      if (
        entry.revision <= previous.revision || entry.rootRequestId !== previous.rootRequestId ||
        !same(entry.intent.vault, previous.intent.vault)
      ) return reject("invalid-supersession");
      superseded.add(previous.requestId);
    }
    for (const r of known.values()) {
      if (superseded.has(r.requestId)) {
        reasons.add("superseded");
        continue;
      }
      if (millis(r.readyAt) > t) {
        future = min(future ?? millis(r.readyAt), millis(r.readyAt));
        continue;
      }
      const state = policy.states[r.requestId], limits = rules.byConfig[r.configHash];
      if (!limits || !state) {
        reasons.add(!limits ? "unapproved-routing-policy" : "missing-current-state");
        continue;
      }
      if (
        !signedGain(limits.minPairGainQuote) || !isUint(limits.maxAllInCostQuote) ||
        !Array.isArray(limits.requiredAlternativeVenues) ||
        !limits.requiredAlternativeVenues.every((v) => typeof v === "string" && v.length > 0)
      ) return reject("invalid-operator-limits");
      const error = stateError(r as Request, state.snapshot, state, block, t, margin);
      if (error) {
        invalidatedPeer = true;
        reasons.add(error);
        continue;
      }
      const waitUntil = min(
        millis(r.readyAt) + min(BigInt(r.maxMatchWaitMs!), BigInt(rules.maxMatchWaitMs)),
        min(BigInt(r.intent.deadline), BigInt(state.snapshot.policy.expiry)) * 1000n - margin,
      );
      const resume = state.nonceUsed === true && state.flowOpen === true;
      candidates.push({ request: r, snapshot: state.snapshot, limits, waitUntil, resume });
    }
    // An open flow rests a live order, so its settlement goes first and alone (spec 3.5, paired resume).
    candidates.sort((a, b) =>
      Number(b.resume) - Number(a.resume) || lex(a.request.readyAt, b.request.readyAt) ||
      lex(a.request.requestId, b.request.requestId)
    );
    if (candidates.some((c) => c.resume)) reasons.add("flow-resume-single");
    if (!candidates.length) {
      if (future !== undefined && BigInt(rules.maxMatchWaitMs) > 0n) {
        reasons.add("not-ready");
        const wake = min(future, t + BigInt(rules.maxMatchWaitMs));
        return result({ kind: "wait", reconsiderAt: new Date(Number(wake)).toISOString() });
      }
      return reject([...reasons].sort(lex)[0] ?? "no-ready-requests");
    }
    const qids = new Map<string, Hash>();
    for (const q of quotes) {
      if (qids.has(q.quoteId)) return reject("duplicate-quote-id");
      qids.set(q.quoteId, hashRecord(q));
    }
    const routes = new Map<string, QueueRoute>();
    for (const route of policy.routes) {
      if (
        route.blockHash !== block.hash || route.modelDigest !== rules.modelDigest ||
        millis(route.availableAt) > t
      ) continue;
      if (
        route.quoteIds.length !== route.quoteHashes.length || !route.quoteIds.length ||
        route.quoteIds.some((id, i) => qids.get(id) !== route.quoteHashes[i])
      ) continue;
      const key = routeKey(route.quoteIds);
      if (routes.has(key)) return reject("ambiguous-route-assessment");
      routes.set(key, route);
    }
    function screen(c: Candidate, q: RFQRecord, peer?: Candidate, other?: RFQRecord) {
      const context = {
        block,
        now,
        solver: q.solver ?? c.snapshot.curator,
        priceWad: c.snapshot.market.priceWad,
      };
      const leg = q.scope === "operator-alternative"
        ? qualifyAlternative(c.request, q, context)
        : qualifyQuote(c.request, q, context, peer?.request);
      if (!leg.ok) {
        reasons.add(leg.reasonCode);
        return;
      }
      if (millis(q.expiresAt) <= t + margin) {
        reasons.add("quote-submission-window");
        return;
      }
      const route = routes.get(routeKey(other ? [q.quoteId, other.quoteId] : [q.quoteId]));
      if (!route) {
        reasons.add("route-unverified");
        return { unknown: true } as const;
      }
      if (route.executable !== true) {
        reasons.add("route-not-executable");
        return;
      }
      const costs = route.legs[c.request.requestId];
      if (
        !costs || !isUint(costs.networkQuote) || !isUint(costs.delayQuote) || !isUint(costs.otherQuote) ||
        (q.includesNetworkCost && costs.networkQuote !== "0")
      ) {
        reasons.add("incomplete-costs");
        return { unknown: true } as const;
      }
      const allIn = leg.value.netCostWad +
        WAD * (BigInt(costs.networkQuote) + BigInt(costs.delayQuote) + BigInt(costs.otherQuote));
      if (q.scope !== "operator-alternative") {
        const { assets, policy: mandate, remainingBudgetQuote } = c.snapshot;
        const nav = BigInt(assets.token1) + BigInt(assets.token0) * BigInt(context.priceWad) / (10n ** 18n);
        const cap = min(
          BigInt(c.request.intent.maxActionCostQuote),
          min(BigInt(remainingBudgetQuote), nav * BigInt(mandate.maxActionCostBps) / 10000n),
        );
        if (leg.value.costQuote > cap) {
          reasons.add("vault-cost-limit");
          return;
        }
      }
      return { cost: allIn } as const;
    }
    function baselines(c: Candidate) {
      let bestSingle: { quote: RFQRecord; cost: bigint } | undefined, external: bigint | undefined;
      const missing = new Set(c.limits.requiredAlternativeVenues);
      let unknown = false;
      for (
        const q of quotes.filter((q) => q.requestId === c.request.requestId && q.scope !== "paired-residual")
      ) {
        const v = screen(c, q);
        if (!v) continue;
        if (v.unknown) {
          unknown = true;
          continue;
        }
        if (q.scope === "operator-alternative") {
          missing.delete(q.venueId);
          external = min(external ?? v.cost, v.cost);
        } else if (
          !bestSingle || v.cost < bestSingle.cost ||
          (v.cost === bestSingle.cost && lex(q.quoteId, bestSingle.quote.quoteId) < 0)
        ) bestSingle = { quote: q, cost: v.cost };
      }
      if (missing.size) reasons.add("missing-operator-alternative");
      return { bestSingle, external, complete: !unknown && !missing.size };
    }
    const [head, ...others] = candidates, base = baselines(head), id = head.request.requestId;
    const peers = head.resume ? [] : others;
    const pairs = quotes.filter((q) => q.scope === "paired-residual" && q.requestId === id);
    function enough(cost: bigint, c: Candidate, alts: ReturnType<typeof baselines>) {
      const independent = alts.bestSingle?.cost;
      const best = independent === undefined ? alts.external : min(independent, alts.external ?? independent);
      return alts.complete && best !== undefined && cost <= WAD * BigInt(c.limits.maxAllInCostQuote) &&
        best - cost >= WAD * BigInt(c.limits.minPairGainQuote);
    }
    if (!standalone && t < head.waitUntil && base.complete) {
      for (const peer of peers) {
        if (t >= peer.waitUntil) {
          reasons.add("counterparty-wait-ended");
          continue;
        }
        if (peer.request.intent.sellToken0 === head.request.intent.sellToken0) {
          reasons.add("same-direction");
          continue;
        }
        if (
          same(peer.request.intent.vault, head.request.intent.vault) ||
          peer.request.rootRequestId === head.request.rootRequestId
        ) {
          reasons.add("duplicate-vault-or-objective");
          continue;
        }
        const peerBase = baselines(peer);
        let best: { ids: [string, string]; cost: bigint } | undefined;
        let boundSolverFound = false;
        for (const a of pairs) {
          for (const b of quotes) {
            if (
              b.scope !== "paired-residual" || b.requestId !== peer.request.requestId || !a.solver ||
              !b.solver || !same(a.solver, b.solver)
            ) continue;
            boundSolverFound = true;
            const av = screen(head, a, peer, b), bv = screen(peer, b, head, a);
            if (!av || !bv || av.unknown || bv.unknown) continue;
            if (!enough(av.cost, head, base) || !enough(bv.cost, peer, peerBase)) {
              reasons.add("per-leg-benefit-insufficient");
              continue;
            }
            const ids: [string, string] = [a.quoteId, b.quoteId], cost = av.cost + bv.cost;
            if (
              !best || cost < best.cost || (cost === best.cost && lex(routeKey(ids), routeKey(best.ids)) < 0)
            ) best = { ids, cost };
          }
        }
        if (!boundSolverFound) reasons.add("no-joint-solver-quote");
        if (best) {
          reasons.add("paired-within-both-limits");
          return result({ kind: "paired", requestIds: [id, peer.request.requestId], quoteIds: best.ids });
        }
      }
    }
    const single = base.bestSingle;
    // Stop before the last executable single quote expires, leaving the full inclusion margin.
    let wake = head.waitUntil;
    if (single) wake = min(wake, millis(single.quote.expiresAt) - margin - 1n);
    if (future !== undefined) wake = min(wake, future);
    if (!standalone && !head.resume && t < wake && !peers.length && !invalidatedPeer) {
      reasons.add("awaiting-counterparty");
      return result({ kind: "wait", reconsiderAt: new Date(Number(wake)).toISOString() });
    }
    if (
      base.complete && single && single.cost <= WAD * BigInt(head.limits.maxAllInCostQuote) &&
      (base.external === undefined || single.cost <= base.external)
    ) {
      reasons.add(t >= head.waitUntil ? "wait-limit-single" : "standalone-preferred");
      return result({ kind: "single", requestIds: [id], quoteIds: [single.quote.quoteId] });
    }
    const rejection = reject(
      base.external !== undefined && single && single.cost > base.external
        ? "operator-alternative-preferred"
        : "no-qualified-standalone",
    );
    return { ...rejection, fallbackRequestId: id };
  } catch {
    return reject("invalid-queue-input");
  }
}
export function explainExecution(
  requests: DecisionRecord[],
  quotes: RFQRecord[],
  now: UTC,
  policy: QueuePolicy,
) {
  return select(requests, quotes, now, policy, false);
}
export function explainStandalone(
  request: DecisionRecord,
  quotes: RFQRecord[],
  now: UTC,
  policy: QueuePolicy,
) {
  return select([request], quotes, now, policy, true);
}
export function chooseStandalone(
  request: DecisionRecord,
  quotes: RFQRecord[],
  now: UTC,
  policy: QueuePolicy,
): ExecutionChoice {
  return explainStandalone(request, quotes, now, policy).choice;
}
export function chooseExecution(
  requests: DecisionRecord[],
  quotes: RFQRecord[],
  now: UTC,
  policy: QueuePolicy,
): ExecutionChoice {
  return explainExecution(requests, quotes, now, policy).choice;
}
