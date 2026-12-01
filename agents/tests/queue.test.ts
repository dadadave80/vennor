import { expect, test } from "bun:test";
import { type DecisionRecord, hashIntent, type RFQRecord } from "@vennor/sdk";
import { hashRecord } from "../src/hash";
import { configHashFor, decide } from "../src/manager";
import {
  chooseExecution,
  chooseStandalone,
  type ExecutionChoice,
  explainExecution,
  type QueuePolicy,
  type QueueRoute,
  type QueueRules,
} from "../src/queue";
import { managerFixture } from "./fixtures";

const WAD = 10n ** 18n;
function fixture(partial = false, broad = false, sameDirection = false) {
  const a = managerFixture(), b = managerFixture();
  b.snapshot.vault = "0x0000000000000000000000000000000000000011";
  b.config.vault = b.snapshot.vault;
  b.config.targetBaseBps = sameDirection ? "4500" : "5500";
  if (partial) b.config.maxSellToken1 = "1000000000";
  if (broad) {
    a.config.priceBandBps = "10";
    b.config.priceBandBps = "10";
  }
  a.config.configHash = configHashFor(a.config);
  b.config.configHash = configHashFor(b.config);
  const requests = [decide(a.snapshot, a.config), decide(b.snapshot, b.config)];
  const snapshots = [a.snapshot, b.snapshot], block = a.snapshot.market.block;
  const instant = (offset: number) => new Date(Number(block.timestamp) * 1000 + offset).toISOString();
  const rules: QueueRules = {
    priority: "ready-at-then-request-id",
    modelDigest: hashRecord("test-cost-model"),
    maxMatchWaitMs: "10000",
    submissionMarginMs: "2000",
    byConfig: Object.fromEntries(
      requests.map(
        (r) => [r.configHash, {
          minPairGainQuote: "0",
          maxAllInCostQuote: "10000000",
          requiredAlternativeVenues: [],
        }],
      ),
    ),
  };
  const policy: QueuePolicy = {
    rules,
    configHash: hashRecord(rules),
    block,
    states: Object.fromEntries(
      requests.map((r, i) => [r.requestId!, { snapshot: snapshots[i], nonceUsed: false }]),
    ),
    routes: [],
  };
  const quotes: RFQRecord[] = [];
  const digest = (r: DecisionRecord) =>
    hashIntent(r.intent!, {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(block.chainId),
      verifyingContract: r.market!.clearinghouse,
    });
  const price = BigInt(a.snapshot.market.priceWad);
  function quote(index: number, paired: boolean): RFQRecord {
    const r = requests[index], peer = requests[1 - index], i = r.intent!, market = r.market!;
    const sale = BigInt(i.sellAmount);
    const matched = paired && !sameDirection
      ? (index === 0 ? BigInt(peer.intent!.sellAmount) * WAD / price : sale)
      : 0n;
    const residual = sale - matched;
    return {
      schema: "vennor.rfq.v1",
      quoteId: (paired ? "p" : "s") + index,
      requestId: r.requestId!,
      venueId: "team-test",
      chainId: block.chainId,
      clearinghouse: market.clearinghouse,
      poolId: market.poolId,
      intentDigest: digest(r),
      counterpartyIntentDigest: paired ? digest(peer) : null,
      solver: a.snapshot.curator,
      referencePriceWad: String(price),
      scope: paired ? "paired-residual" : "single-full-input",
      basis: "firm",
      availableAt: instant(0),
      expiresAt: instant(35000),
      asOf: block,
      sellToken: (i.sellToken0 ? market.currency0 : market.currency1).address,
      buyToken: (i.sellToken0 ? market.currency1 : market.currency0).address,
      sellAmount: String(residual),
      buyAmountGross: paired
        ? String(i.sellToken0 ? residual * price / WAD : residual * WAD / price)
        : i.minBuyAmount,
      explicitFeeQuote: "0",
      includesNetworkCost: false,
      fundingCheck: "chain-snapshot",
      fundingCheckBlock: block,
      rawQuote: a.config.authority,
    };
  }
  quotes.push(quote(0, false), quote(1, false), quote(0, true), quote(1, true));
  function route(qs: RFQRecord[]): QueueRoute {
    return {
      quoteIds: qs.map((q) => q.quoteId),
      quoteHashes: qs.map(hashRecord),
      blockHash: block.hash,
      availableAt: instant(0),
      modelDigest: rules.modelDigest,
      executable: true,
      legs: Object.fromEntries(
        qs.map((q) => [q.requestId, { networkQuote: "1", delayQuote: "0", otherQuote: "0" }]),
      ),
    };
  }
  policy.routes = [route([quotes[0]]), route([quotes[1]]), route(quotes.slice(2))];
  const go = (rs = requests, offset = 0) => explainExecution(rs, quotes, instant(offset), policy);
  return { requests, quotes, policy, go, route, instant };
}
test("full and partial crosses choose both exact residual quotes independently of input order", () => {
  for (const partial of [false, true]) {
    const f = fixture(partial);
    const selected = f.go().choice;
    expect(selected.kind).toBe("paired");
    f.quotes.reverse();
    expect(f.go([...f.requests].reverse()).choice).toEqual(selected);
  }
});
test("same direction, non-singleton bands, unfunded pairs and a counterpart closure choose standalone", () => {
  const unfunded = fixture();
  unfunded.policy.routes[2].executable = false;
  const closed = fixture();
  closed.policy.states[closed.requests[1].requestId!].snapshot.phase = "Closed";
  for (const f of [fixture(false, false, true), fixture(false, true), unfunded, closed]) {
    expect(f.go().choice.kind).toBe("single");
  }
});
test("a cheaper external option vetoes a pair even with aggregate surplus; missing or already embedded costs block claims", () => {
  const f = fixture();
  const q: RFQRecord = {
    ...f.quotes[0],
    quoteId: "outside",
    scope: "operator-alternative",
    venueId: "external",
    solver: null,
    buyAmountGross: String(
      BigInt(f.quotes[0].sellAmount) * BigInt(f.quotes[0].referencePriceWad) / WAD + 1000n,
    ),
  };
  f.quotes.push(q);
  f.policy.routes.push(f.route([q]));
  expect(f.go().choice.kind).not.toBe("paired");
  const retry = f.go([f.requests[0]], 10000);
  expect(retry.choice).toEqual({ kind: "reject", reasonCode: "operator-alternative-preferred" });
  expect(retry.fallbackRequestId).toBe(f.requests[0].requestId!);
  const g = fixture();
  g.policy.routes[2].legs[g.requests[1].requestId!].otherQuote = null;
  expect(g.go().choice.kind).toBe("single");
  g.policy.routes[2].legs[g.requests[1].requestId!].otherQuote = "0";
  g.quotes[3].includesNetworkCost = true;
  g.policy.routes[2] = g.route(g.quotes.slice(2));
  expect(g.go().choice.kind).toBe("single");
});
test("wait ends at finite routing deadline with room for inclusion; stale, replayed or expired standalone is rejected", () => {
  const f = fixture(), rs = [f.requests[0]];
  expect(f.go(rs).choice).toEqual({ kind: "wait", reconsiderAt: f.instant(10000) });
  expect(f.go(rs, 10000).choice.kind).toBe("single");
  expect(chooseStandalone(rs[0], f.quotes, f.instant(0), f.policy).kind).toBe("single");
  expect(f.go(rs, 35000).choice.kind).toBe("reject");
  f.policy.states[rs[0].requestId!].snapshot.positionEpoch = "10";
  expect(f.go(rs).choice).toEqual({ kind: "reject", reasonCode: "stale-epoch" });
});
test("pin quote terms, expense model, route state, and operator requirements before selection", () => {
  for (
    const mutate of [
      (f: ReturnType<typeof fixture>) => {
        f.quotes[2].explicitFeeQuote = "1";
      },
      (f: ReturnType<typeof fixture>) => {
        f.policy.routes[2].blockHash = hashRecord("old");
      },
      (f: ReturnType<typeof fixture>) => {
        f.policy.routes[2].availableAt = f.instant(1000);
      },
      (f: ReturnType<typeof fixture>) => {
        f.policy.rules.byConfig[f.requests[0].configHash].requiredAlternativeVenues = ["existing-rfq"];
        f.policy.configHash = hashRecord(f.policy.rules);
      },
      (f: ReturnType<typeof fixture>) => {
        f.policy.routes[2].legs[f.requests[1].requestId!].delayQuote = "5000000";
      },
      (f: ReturnType<typeof fixture>) => {
        f.policy.states[f.requests[0].requestId!].nonceUsed = true;
      },
    ]
  ) {
    const f = fixture();
    mutate(f);
    expect(f.go().choice.kind).not.toBe("paired");
  }
});
test("economic ties use FIFO request identity and deterministic quote IDs; inclusion margin advances fallback", () => {
  const f = fixture(), q = f.quotes[0], clone = { ...q, quoteId: "a-cheaper-id" };
  f.quotes.push(clone);
  f.policy.routes.push(f.route([clone]));
  expect(chooseStandalone(f.requests[0], f.quotes, f.instant(0), f.policy)).toEqual({
    kind: "single",
    requestIds: [q.requestId],
    quoteIds: [clone.quoteId],
  });
  q.expiresAt = f.instant(5000);
  clone.expiresAt = q.expiresAt;
  f.policy.routes = [f.route([q]), f.route([clone])];
  expect(f.go([f.requests[0]]).choice).toEqual({ kind: "wait", reconsiderAt: f.instant(2999) });
  expect(f.go([f.requests[0]], 2999).choice.kind).toBe("single");
  f.policy.rules.maxMatchWaitMs = "99999";
  expect(chooseExecution(f.requests, f.quotes, f.instant(0), f.policy)).toEqual({
    kind: "reject",
    reasonCode: "invalid-queue-policy",
  });
});

test("superseded requests cannot be selected after their revision arrives", () => {
  const f = fixture(), older = f.requests[0], newer = structuredClone(older);
  newer.supersedesRequestId = older.requestId;
  newer.revision = older.revision + 1;
  newer.requestId = "updated-authorization";
  newer.decisionId = "updated-decision";
  newer.intent!.nonce = "9";
  f.policy.states[newer.requestId] = f.policy.states[older.requestId!];
  const result = f.go([older, newer], 10000);
  expect(result.reasons).toContain("superseded");
  expect(result.fallbackRequestId).toBe(newer.requestId);
  expect(result.choice.kind).toBe("reject");
});

test("nonoverlapping signed prices and insufficient inclusion time invalidate only the affected instructions", () => {
  const f = fixture(), b = f.requests[1].intent!;
  b.minPriceWad = String(BigInt(b.maxPriceWad) + 1n);
  b.maxPriceWad = b.minPriceWad;
  const result = f.go();
  expect(result.choice.kind).toBe("single");
  expect(result.reasons).toContain("reference-outside-band");
  expect(f.go([f.requests[0]], 598001).choice).toEqual({
    kind: "reject",
    reasonCode: "submission-window-closed",
  });
});

test("a firm operator workflow can supply the independent baseline when a venue has no Vennor single", () => {
  const f = fixture(),
    outside: RFQRecord = {
      ...f.quotes[0],
      quoteId: "external-only",
      scope: "operator-alternative",
      solver: null,
    };
  f.quotes.splice(0, 1, outside);
  f.policy.routes[0] = f.route([outside]);
  expect(f.go().choice.kind).toBe("paired");
  f.policy.routes[0].legs[outside.requestId].networkQuote = null;
  expect(f.go().choice.kind).not.toBe("paired");
});

test("each operator can predeclare a signed benefit floor and still keeps their independent all-in cap", () => {
  const f = fixture(),
    id = f.requests[1].requestId!,
    limits = f.policy.rules.byConfig[f.requests[1].configHash];
  f.policy.routes[2].legs[id].delayQuote = "5000000";
  expect(f.go().choice.kind).toBe("single");
  limits.minPairGainQuote = "-1000000";
  f.policy.configHash = hashRecord(f.policy.rules);
  expect(f.go().choice.kind).toBe("paired");
  limits.maxAllInCostQuote = "4999999";
  f.policy.configHash = hashRecord(f.policy.rules);
  expect(f.go().choice.kind).toBe("single");
});

test("a resumable flow settles singly at once, ahead of a waiting peer; a spent nonce or a foreign flow is refused", () => {
  const f = fixture(), [a, b] = f.requests;
  f.policy.states[a.requestId!] = { ...f.policy.states[a.requestId!], nonceUsed: true, flowOpen: true };
  const single: ExecutionChoice = { kind: "single", requestIds: [a.requestId!], quoteIds: ["s0"] };
  for (const order of [[a, b], [b, a], [a]]) {
    const resumed = f.go(order);
    expect(resumed.choice).toEqual(single);
    expect(resumed.reasons).toContain("flow-resume-single");
  }
  const peer = fixture();
  peer.policy.states[peer.requests[1].requestId!].flowOpen = true;
  peer.policy.states[peer.requests[1].requestId!].nonceUsed = true;
  expect(peer.go().choice).toEqual({ kind: "single", requestIds: [peer.requests[1].requestId!], quoteIds: ["s1"] });
  const spent = fixture();
  spent.policy.states[spent.requests[0].requestId!].nonceUsed = true;
  spent.policy.states[spent.requests[0].requestId!].flowOpen = false;
  expect(spent.go([spent.requests[0]]).choice).toEqual({ kind: "reject", reasonCode: "nonce-consumed" });
  const foreign = fixture();
  foreign.policy.states[foreign.requests[0].requestId!].flowForeign = true;
  expect(foreign.go([foreign.requests[0]]).choice).toEqual({ kind: "reject", reasonCode: "flow-active" });
});
