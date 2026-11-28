import {
  type Address,
  type BlockRef,
  type DecisionRecord,
  hashIntent,
  type Intent,
  isAddress,
  isHash,
  isUint,
  type RFQRecord,
  type UTC,
  validateDecisionRecord,
  validateRFQRecord,
} from "@vennor/sdk";

export interface QuoteContext {
  now: UTC;
  block: BlockRef;
  solver: Address;
  priceWad: string;
}
type Fill = {
  matchedSell: bigint;
  matchedBuy: bigint;
  residualSell: bigint;
  residualBuy: bigint;
  grossBuy: bigint;
  feeQuote: bigint;
  costQuote: bigint;
  netCostQuote: bigint;
  netCostWad: bigint;
};
export type QuoteResult = { ok: true; value: Fill } | { ok: false; reasonCode: string };
const WAD = 10n ** 18n, MAX = (1n << 256n) - 1n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;
const ceil = (a: bigint, b: bigint) => a > 0n ? (a + b - 1n) / b : a / b;
const fail = (reasonCode: string): QuoteResult => ({ ok: false, reasonCode });

export function crossInputs(a: Intent, b: Intent, priceWad: bigint) {
  if (priceWad <= 0n) throw Error("invalid-price");
  if (a.sellToken0 === b.sellToken0) return { matched0: 0n, matched1: 0n };
  const amount0 = BigInt((a.sellToken0 ? a : b).sellAmount),
    amount1 = BigInt((a.sellToken0 ? b : a).sellAmount);
  const matched0 = min(amount0, amount1 * WAD / priceWad);
  return { matched0, matched1: ceil(matched0 * priceWad, WAD) };
}
export function requestDigest(d: DecisionRecord) {
  if (!d.intent || !d.market) throw Error("missing-proposal");
  return hashIntent(d.intent, {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(d.market.block.chainId),
    verifyingContract: d.market.clearinghouse,
  });
}
function knownBlock(b: BlockRef, head: BlockRef) {
  return b.chainId === head.chainId && BigInt(b.number) <= BigInt(head.number) &&
    BigInt(b.timestamp) <= BigInt(head.timestamp) && (b.number !== head.number ||
      (same(b.hash, head.hash) && b.timestamp === head.timestamp));
}
function ready(r: DecisionRecord, c: QuoteContext) {
  if (
    !validateDecisionRecord(r).ok || r.action !== "propose-rebalance" || !r.intent || !r.market ||
    !r.readyAt ||
    r.readyAt > c.now || r.recordedAt > c.now || r.availableAt > c.now || !knownBlock(r.cutoff, c.block)
  ) return false;
  const i = r.intent, now = BigInt(Date.parse(c.now)), price = BigInt(c.priceWad);
  return BigInt(i.validAfter) <= BigInt(c.block.timestamp) && now <= BigInt(i.deadline) * 1000n &&
    BigInt(i.minPriceWad) <= price && price <= BigInt(i.maxPriceWad);
}
function legCost(sell0: boolean, sold: bigint, bought: bigint, p: bigint) {
  const valueSold = sell0 ? ceil(sold * p, WAD) : sold, valueBought = sell0 ? bought : bought * p / WAD;
  if (valueSold > MAX || valueBought > MAX) throw Error("value-overflow");
  return max(0n, valueSold - valueBought);
}
function qualify(
  r: DecisionRecord,
  q: RFQRecord,
  c: QuoteContext,
  alternative: boolean,
  peer?: DecisionRecord,
): QuoteResult {
  try {
    const { block } = c;
    if (
      !isUint(c.priceWad) || c.priceWad === "0" || !isAddress(c.solver) || !isHash(block.hash) ||
      !isUint(block.number) ||
      !isUint(block.chainId) || !isUint(block.timestamp) || new Date(c.now).toISOString() !== c.now ||
      BigInt(block.timestamp) * 1000n > BigInt(Date.parse(c.now))
    ) return fail("invalid-quote-context");
    if (!ready(r, c)) return fail("request-unavailable");
    const i = r.intent!, m = r.market!, p = BigInt(c.priceWad);
    if (!validateRFQRecord(q).ok || q.basis !== "firm") return fail("quote-not-firm");
    if (
      q.scope !== (alternative ? "operator-alternative" : peer ? "paired-residual" : "single-full-input")
    ) return fail("quote-scope");
    if (q.availableAt > c.now || q.expiresAt <= c.now || !knownBlock(q.asOf, block)) {
      return fail("quote-unavailable");
    }
    if (
      !alternative &&
      (!q.solver || !same(q.solver, c.solver) || q.fundingCheck === "none" || !q.fundingCheckBlock ||
        !same(q.fundingCheckBlock.hash, block.hash) || !knownBlock(q.fundingCheckBlock, block) ||
        q.fundingCheckBlock.number !== block.number)
    ) return fail("solver-unfunded-or-unbound");
    if (
      q.chainId !== block.chainId || !same(q.clearinghouse, m.clearinghouse) ||
      !same(q.poolId, i.poolId) ||
      q.requestId !== r.requestId || !same(q.intentDigest, requestDigest(r)) ||
      !same(q.sellToken, (i.sellToken0 ? m.currency0 : m.currency1).address) ||
      !same(q.buyToken, (i.sellToken0 ? m.currency1 : m.currency0).address)
    ) return fail("quote-binding");
    let matchedSell = 0n, matchedBuy = 0n;
    if (peer) {
      if (
        !ready(peer, c) || !peer.intent || !peer.market || peer.requestId === r.requestId ||
        peer.rootRequestId === r.rootRequestId ||
        !same(peer.market.clearinghouse, m.clearinghouse) || !same(peer.intent.poolId, i.poolId) ||
        same(peer.intent.vault, i.vault) || !q.counterpartyIntentDigest ||
        !same(q.counterpartyIntentDigest, requestDigest(peer)) ||
        peer.intent.sellToken0 === i.sellToken0
      ) return fail("counterparty-binding");
      if (
        max(BigInt(i.minPriceWad), BigInt(peer.intent.minPriceWad)) !== p ||
        min(BigInt(i.maxPriceWad), BigInt(peer.intent.maxPriceWad)) !== p ||
        BigInt(q.referencePriceWad) !== p
      ) {
        return fail("paired-price-not-pinned");
      }
      const { matched0, matched1 } = crossInputs(i, peer.intent, p);
      if (!matched0 || !matched1) return fail("empty-cross");
      matchedSell = i.sellToken0 ? matched0 : matched1;
      matchedBuy = i.sellToken0 ? matched1 : matched0;
    }
    const sold = BigInt(i.sellAmount),
      residualSell = sold - matchedSell,
      residualBuy = BigInt(q.buyAmountGross);
    const grossBuy = matchedBuy + residualBuy, feeQuote = BigInt(q.explicitFeeQuote);
    if (
      BigInt(q.sellAmount) !== residualSell || (residualSell === 0n) !== (residualBuy === 0n) ||
      grossBuy > MAX
    ) {
      return fail("residual-input-or-output");
    }
    const costQuote = legCost(i.sellToken0, matchedSell, matchedBuy, p) +
      legCost(i.sellToken0, residualSell, residualBuy, p) + feeQuote;
    if (
      grossBuy < BigInt(i.minBuyAmount) || feeQuote > BigInt(i.maxExplicitFeeQuote) ||
      costQuote > BigInt(i.maxActionCostQuote)
    ) {
      return fail("signed-fill-limit");
    }
    const netCostWad = (i.sellToken0 ? sold * p - grossBuy * WAD : sold * WAD - grossBuy * p) +
      feeQuote * WAD;
    // Session reconciliation can increase the on-chain debit above this fill-only charge.
    return {
      ok: true,
      value: {
        matchedSell,
        matchedBuy,
        residualSell,
        residualBuy,
        grossBuy,
        feeQuote,
        costQuote,
        netCostWad,
        netCostQuote: ceil(netCostWad, WAD),
      },
    };
  } catch {
    return fail("malformed-quote-input");
  }
}
export function qualifyQuote(
  r: DecisionRecord,
  q: RFQRecord,
  c: QuoteContext,
  peer?: DecisionRecord,
): QuoteResult {
  return qualify(r, q, c, false, peer);
}
export function qualifyAlternative(r: DecisionRecord, q: RFQRecord, c: QuoteContext): QuoteResult {
  return qualify(r, q, c, true);
}
