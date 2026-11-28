import { expect, test } from "bun:test";
import { type DecisionRecord, hashIntent, type Intent, type RFQRecord } from "@vennor/sdk";
import { decide } from "../src/manager";
import { managerFixture } from "./fixtures";
import { crossInputs, qualifyAlternative, qualifyQuote } from "../src/rfq";

function fixture() {
  const { snapshot, config } = managerFixture();
  const request = decide(snapshot, config, "7");
  const second = structuredClone(request);
  second.intent!.vault = ("0x" + "bc".repeat(20)) as Intent["vault"];
  second.requestId = "second";
  second.decisionId = "second-decision";
  second.rootRequestId = "second-root";
  second.intent!.sellToken0 = false;
  second.intent!.sellAmount = "1000000000";
  second.intent!.minBuyAmount = "490000000000000000";
  const solver = ("0x" + "cc".repeat(20)) as Intent["vault"];
  const context = {
    now: request.readyAt!,
    block: snapshot.market.block,
    solver,
    priceWad: snapshot.market.priceWad,
  };
  return { request, second, context };
}
const digest = (d: DecisionRecord) =>
  hashIntent(d.intent!, {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(d.market!.block.chainId),
    verifyingContract: d.market!.clearinghouse,
  });
function quoteFor(
  d: DecisionRecord,
  ctx: ReturnType<typeof fixture>["context"],
  peer?: DecisionRecord,
): RFQRecord {
  const i = d.intent!, m = d.market!;
  const { matched0, matched1 } = peer
    ? crossInputs(i, peer.intent!, BigInt(ctx.priceWad))
    : { matched0: 0n, matched1: 0n };
  const sell = BigInt(i.sellAmount) - (i.sellToken0 ? matched0 : matched1);
  const price = BigInt(ctx.priceWad);
  const buy = i.sellToken0 ? sell * price / (10n ** 18n) : sell * (10n ** 18n) / price;
  return {
    schema: "vennor.rfq.v1",
    quoteId: "q-" + d.requestId,
    requestId: d.requestId!,
    venueId: "fixture",
    chainId: m.block.chainId,
    clearinghouse: m.clearinghouse,
    poolId: m.poolId,
    intentDigest: digest(d),
    counterpartyIntentDigest: peer ? digest(peer) : null,
    solver: ctx.solver,
    referencePriceWad: ctx.priceWad,
    scope: peer ? "paired-residual" : "single-full-input",
    basis: "firm",
    availableAt: ctx.now,
    expiresAt: new Date(Date.parse(ctx.now) + 60_000).toISOString(),
    asOf: ctx.block,
    sellToken: (i.sellToken0 ? m.currency0 : m.currency1).address,
    buyToken: (i.sellToken0 ? m.currency1 : m.currency0).address,
    sellAmount: String(sell),
    buyAmountGross: String(buy),
    explicitFeeQuote: "0",
    includesNetworkCost: false,
    fundingCheck: "local-simulation",
    fundingCheckBlock: ctx.block,
    rawQuote: { pathOrUri: "fixture://terms", sha256: "42".repeat(32) },
  };
}

test("partial crossing uses exact residual input and full-match legs require zero output", () => {
  const { request, second, context } = fixture();
  const a = quoteFor(request, context, second), b = quoteFor(second, context, request);
  const left = qualifyQuote(request, a, context, second);
  expect(left.ok).toBe(true);
  if (left.ok) {
    expect(left.value.matchedSell).toBe(500000000000000000n);
    expect(left.value.residualSell).toBe(500000000000000000n);
  }
  expect(qualifyQuote(second, b, context, request).ok).toBe(true);
  expect(qualifyQuote(second, { ...b, buyAmountGross: "1" }, context, request).ok).toBe(false);
  expect(qualifyQuote(request, { ...a, sellAmount: request.intent!.sellAmount }, context, second).ok)
    .toBe(false);
});

test("rejects quote or peer substitutions and unbound local funding", () => {
  const { request, second, context: c } = fixture(), q = quoteFor(request, c, second);
  for (
    const edit of [
      { intentDigest: digest(second) },
      { counterpartyIntentDigest: digest(request) },
      { chainId: "1" },
      { requestId: "different" },
      { clearinghouse: c.solver },
      { poolId: c.block.hash },
      { solver: q.sellToken },
      { sellToken: q.buyToken },
      { asOf: { ...c.block, hash: q.intentDigest } },
      { fundingCheck: "none", fundingCheckBlock: null },
      { fundingCheckBlock: { ...c.block, hash: q.intentDigest } },
      { basis: "indicative" },
      { availableAt: new Date(Date.parse(c.now) + 1).toISOString() },
      { expiresAt: c.now },
    ] as Partial<RFQRecord>[]
  ) expect(qualifyQuote(request, { ...q, ...edit }, c, second).ok).toBe(false);
  second.intent!.nonce = "123";
  expect(qualifyQuote(request, q, c, second).ok).toBe(false);
});

test("singleton intersection pins paired terms while single full input can retain a wider band", () => {
  const { request: a, second: b, context: c } = fixture(), p = BigInt(c.priceWad);
  a.intent!.minPriceWad = String(p - 10n);
  b.intent!.maxPriceWad = String(p + 10n);
  const pair = quoteFor(a, c, b);
  expect(qualifyQuote(a, pair, c, b).ok).toBe(true);
  expect(qualifyQuote(a, { ...pair, referencePriceWad: String(p + 1n) }, c, b).ok).toBe(false);
  expect(qualifyQuote(a, pair, { ...c, priceWad: String(p + 1n) }, b).ok).toBe(false);
  a.intent!.maxPriceWad = String(p + 10n);
  expect(qualifyQuote(a, quoteFor(a, c, b), c, b).ok).toBe(false);
  expect(qualifyQuote(a, { ...quoteFor(a, c), referencePriceWad: String(p - 3n) }, c).ok).toBe(true);
});

test("external venue can bind its own full-input offer without a Vennor solver", () => {
  const { request, context: c } = fixture(),
    q = {
      ...quoteFor(request, c),
      scope: "operator-alternative" as const,
      solver: null,
      fundingCheck: "none" as const,
      fundingCheckBlock: null,
    };
  expect(qualifyAlternative(request, q, c).ok).toBe(true);
  expect(qualifyQuote(request, q, c).ok).toBe(false);
  expect(qualifyAlternative(request, { ...q, scope: "single-full-input" }, c).ok).toBe(false);
});

test("gross minimum, token1 fee and summed adverse fill costs are independent bounds", () => {
  const { request: a, second: b, context: c } = fixture();
  const p = 15n * 10n ** 17n;
  c.priceWad = String(p);
  for (const r of [a, b]) {
    const i = r.intent!;
    i.minPriceWad = c.priceWad;
    i.maxPriceWad = c.priceWad;
    i.minBuyAmount = "0";
    i.maxExplicitFeeQuote = "1";
    i.maxActionCostQuote = "2";
  }
  a.intent!.sellAmount = "1";
  b.intent!.sellAmount = "5";
  const q = { ...quoteFor(b, c, a), buyAmountGross: "3", explicitFeeQuote: "1" };
  // B pays 2 quote atoms for 1 base, then obtains 3 more base for its remaining 3 quote atoms.
  const fill = qualifyQuote(b, q, c, a);
  expect(fill.ok).toBe(true);
  if (fill.ok) {
    expect(fill.value.costQuote).toBe(2n);
    expect(fill.value.netCostWad).toBe(0n);
  }
  expect(qualifyQuote(b, { ...q, explicitFeeQuote: "2" }, c, a).ok).toBe(false);
  b.intent!.maxActionCostQuote = "1";
  expect(qualifyQuote(b, { ...q, intentDigest: digest(b) }, c, a).ok).toBe(false);
  b.intent!.maxActionCostQuote = "2";
  b.intent!.minBuyAmount = "5";
  expect(qualifyQuote(b, { ...q, intentDigest: digest(b) }, c, a).ok).toBe(false);
});

test("zero-trade standalone and 512-bit intermediate crossing", () => {
  const { request: a, second: b, context: c } = fixture();
  a.intent!.sellAmount = "0";
  a.intent!.minBuyAmount = "0";
  expect(qualifyQuote(a, quoteFor(a, c), c).ok).toBe(true);
  expect(qualifyQuote(a, quoteFor(a, c, b), c, b).ok).toBe(false);
  const limit = (1n << 256n) - 1n;
  a.intent!.sellAmount = String(limit);
  b.intent!.sellAmount = String(limit);
  expect(crossInputs(a.intent!, b.intent!, limit)).toEqual({ matched0: 10n ** 18n, matched1: limit });
  b.intent!.sellToken0 = true;
  expect(crossInputs(a.intent!, b.intent!, limit)).toEqual({ matched0: 0n, matched1: 0n });
});

import { createHash } from "node:crypto";
import { type PublicClient } from "viem";
import { LOCAL_RFQ_MODEL_DIGEST, localRFQProvider } from "../fixtures/local-rfq";

test("local provider binds exact artifact bytes, allowances, phase and modeled terms", async () => {
  const { request, second, context } = fixture(), { block } = context;
  let capacity = (1n << 256n) - 1n;
  const client = {
    getChainId: async () => 31337,
    getBlock: async () => ({ timestamp: BigInt(block.timestamp), hash: block.hash }),
    readContract: async (call: { blockHash: string; requireCanonical: boolean }) => {
      expect(call.blockHash).toBe(block.hash);
      expect(call.requireCanonical).toBe(true);
      return capacity;
    },
  } as unknown as PublicClient;
  const provider = localRFQProvider({ client });
  const input = {
    ...context,
    requests: [request, second],
    phase: "initial" as const,
    signal: new AbortController().signal,
  };
  const result = await provider(input);
  expect(result.quotes.length).toBe(4);
  for (const q of result.quotes) {
    const source = decodeURIComponent(q.rawQuote.pathOrUri.slice("data:application/json,".length));
    expect(q.rawQuote.sha256).toBe(createHash("sha256").update(source).digest("hex"));
    expect(JSON.parse(source).model.source).toContain("synthetic");
    expect(q.basis).toBe("firm");
  }
  expect(result.routes.every((r) => r.modelDigest === LOCAL_RFQ_MODEL_DIGEST)).toBe(true);
  request.intent!.minPriceWad = second.intent!.minPriceWad = "1999999999";
  const broad = await provider(input);
  expect(
    broad.quotes.filter((q) => q.scope === "paired-residual").every((q) => q.basis === "indicative"),
  ).toBe(true);
  capacity = 0n;
  const fresh = await provider({ ...input, phase: "fresh-single", requests: [request] });
  expect(fresh.quotes.length).toBe(1);
  expect(fresh.quotes[0].basis).toBe("indicative");
  expect(fresh.routes[0].executable).toBe(false);
});
