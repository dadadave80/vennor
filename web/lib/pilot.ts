// A single full-size order. All amounts are in quote-token atoms. Outside routes are already net.
export interface PilotOrder {
  sellerFallback: bigint;
  buyerFallback: bigint;
  sellerFloor: bigint;
  buyerCap: bigint;
  sellerCost: bigint;
  buyerCost: bigint;
  expires: number;
}

export function compareOrder(order: PilotOrder, bid: bigint, now: number) {
  const proceeds = bid - order.sellerCost;
  const spend = bid + order.buyerCost;
  const sellerGain = proceeds - order.sellerFallback;
  const buyerGain = order.buyerFallback - spend;
  let status: "expired" | "revise" | "eligible" = "revise";
  if (now >= order.expires) status = "expired";
  else if (sellerGain > 0n && buyerGain > 0n && proceeds >= order.sellerFloor && spend <= order.buyerCap) {
    status = "eligible";
  }
  return { status, proceeds, spend, sellerGain, buyerGain };
}

// Split the surplus equally, constrained by each side's absolute limits and strict improvement.
export function fairBid(order: PilotOrder): bigint | null {
  const floor = order.sellerFloor > order.sellerFallback ? order.sellerFloor : order.sellerFallback + 1n;
  const ceiling = order.buyerCap < order.buyerFallback ? order.buyerCap : order.buyerFallback - 1n;
  const low = floor + order.sellerCost;
  const high = ceiling - order.buyerCost;
  if (low > high) return null;
  const midpoint = (order.sellerFallback + order.sellerCost + order.buyerFallback - order.buyerCost) / 2n;
  if (midpoint < low) return low;
  return midpoint > high ? high : midpoint;
}

export interface DepthInterval { start: number; end: number; buyBps: number; sellBps: number }

// Each interval represents the validity window of two simultaneous quotes at the specified size.
export function assessDepth(windowSeconds: number, limitBps: number, intervals: readonly DepthInterval[]) {
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds <= 0 ||
      !Number.isSafeInteger(limitBps) || limitBps < 0) throw Error("Invalid depth target");
  let previousEnd = 0, pass = 0, fail = 0;
  for (const { start, end, buyBps, sellBps } of intervals) {
    if (![start, end, buyBps, sellBps].every(Number.isSafeInteger) ||
        start < previousEnd || end <= start || end > windowSeconds || buyBps < 0 || sellBps < 0) {
      throw Error("Invalid depth observation");
    }
    if (buyBps <= limitBps && sellBps <= limitBps) pass += end - start;
    else fail += end - start;
    previousEnd = end;
  }
  return { pass, fail, unknown: windowSeconds - pass - fail };
}

export interface DepthSeries {
  pool: string;
  startUtc: string;
  windowSeconds: number;
  sizeUsdAtReference: number;
  intervals: DepthInterval[];
  managementCharges?: { usdcAtoms: string; source: string } | null;
}

export function readDepthSeries(json: string): DepthSeries {
  const data = JSON.parse(json);
  if (!data || typeof data.pool !== "string" || !data.pool.trim() || data.pool.length > 128 ||
      typeof data.startUtc !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(data.startUtc) ||
      !Number.isFinite(Date.parse(data.startUtc)) ||
      new Date(data.startUtc).toISOString() !== data.startUtc.replace("Z", ".000Z") ||
      !Number.isSafeInteger(data.sizeUsdAtReference) || data.sizeUsdAtReference <= 0 ||
      !Array.isArray(data.intervals) || data.intervals.length > 4096) {
    throw Error("Check the pool, UTC start, fixed trade size and intervals against the example.");
  }
  if (data.intervals.some((row: unknown) => row === null || typeof row !== "object")) {
    throw Error("Each interval needs a start, end and two price impacts.");
  }
  const charges = data.managementCharges;
  if (charges != null && (typeof charges.usdcAtoms !== "string" || !/^(0|[1-9]\d{0,77})$/.test(charges.usdcAtoms) ||
      typeof charges.source !== "string" || !charges.source.trim() || charges.source.length > 256)) {
    throw Error("Management charges need an amount in USDC atoms and a source for the window.");
  }
  assessDepth(data.windowSeconds, 0, data.intervals);
  return data;
}

export interface CashOffer { desk: string; proceeds: bigint; fee: bigint; expires: number }

// Each offer converts the identical entire base leg. Existing quote-token entitlement stays with the LP.
export function compareCashExit(inKindQuote: bigint, outsideNetConversion: bigint, minimumCash: bigint,
  offers: readonly CashOffer[], now: number) {
  let best: { desk: string; cash: bigint; gain: bigint } | null = null;
  for (const offer of offers) {
    const cash = inKindQuote + offer.proceeds - offer.fee;
    const gain = cash - inKindQuote - outsideNetConversion;
    if (now < offer.expires && cash >= minimumCash && gain > 0n && (!best || cash > best.cash)) {
      best = { desk: offer.desk, cash, gain };
    }
  }
  return best;
}
