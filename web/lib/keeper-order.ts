// Client-safe reads of a pair snapshot: whether a rebalance order rests, can fill nothing more, lapsed or is held back.
import type { PairSnapshot } from "./pair-observer";

type FlowFields = { flowOpen: boolean; flowDeadline?: string };
/** An open flow past its deadline fills nothing: the hook refuses fills after it. Chain time, never the wall clock. */
export function flowLapsed(v: FlowFields, timestamp: number) {
  return v.flowOpen && v.flowDeadline !== undefined && BigInt(v.flowDeadline) < BigInt(timestamp);
}
export const lapsedLine = "Rebalance order lapsed · the keeper replaces it on its next run";

/**
 * How long a solver's signed quote lasts. The keeper awards a quote on the run after the one that first sees it, and
 * GitHub can start each 5-minute run 15 minutes late, so a keeper quote must outlive two late runs and the settlement:
 * (5 + 15) × 2 minutes plus a few for the solver. A curator awards public rooms by hand and invited ones at once.
 */
export const quoteSeconds = { keeper: 2700n, public: 1200n, invite: 180n } as const;

/** A quote's expiry: its lifetime from chain time now, never past the request's signed deadline. */
export function quoteExpiry(kind: keyof typeof quoteSeconds, now: bigint, deadline: bigint) {
  const end = now + quoteSeconds[kind];
  return end < deadline ? end : deadline;
}

/** When the keeper runs and when it awards a keeper request, as the solver desk says it. */
export const awardTiming = "The keeper runs every 5 minutes and awards a quote on the run after the one that first sees it, " +
  "usually 5 to 10 minutes after you quote. GitHub sometimes starts its runs late, which can add 15 minutes or more.";

type Market = PairSnapshot["market"];
type GapFields = { maxSpotDeviation: number };
/** The pool spot's distance from the reference when it exceeds the mandate's maxSpotDeviation, else null. */
function spotGap(market: Market, v: GapFields) {
  if (!market) return null;
  const gap = Math.abs(market.spotTick - market.referenceTick);
  return gap > v.maxSpotDeviation ? gap : null;
}
const gapDetail = (gap: number, v: GapFields) =>
  `the pool price is ${gap} ticks from its reference, more than the mandate's ${v.maxSpotDeviation}`;

export type OpenOrder = {
  kind: "filled" | "lapsed" | "gap" | "resting";
  /** The short status for the pair card, banners, role reasons and the solver desk. */
  line: string;
  /** The full explanation, shown once on the keeper card; null when the short line says it all. */
  detail: string | null;
};

/**
 * The state of the order open on a vault, or null when none is open: nothing left to fill (0 remaining, which stays
 * open until the keeper's next run closes it), lapsed, held by a spot gap (no solver can settle it while the
 * spot is that far from the reference), or resting. Only vault A carries the keeper's order.
 */
export function openOrder(
  snapshot: Pick<PairSnapshot, "keeper" | "market" | "vaults" | "timestamp">,
  index = 0,
): OpenOrder | null {
  const v = snapshot.vaults[index];
  if (!v?.flowOpen) return null;
  const keeper = index === 0 && !!snapshot.keeper;
  // The vault reads 0 left when public swaps bought all of it, and also after a pause and resume: the pause withdrew
  // what was left from the hook and resuming does not return it. Either way the order fills nothing more.
  if (v.flowRemaining === "0") {
    return {
      kind: "filled",
      line: "Rebalance order can fill nothing more · " + (keeper ? "the keeper replaces it on its next run" : "it stays until it is closed"),
      detail: keeper ? "Nothing is left of vault A's rebalance order for swaps to fill: public swaps bought all of it, or a pause withdrew the rest. The keeper closes it and opens a new one on its next run." : null,
    };
  }
  if (flowLapsed(v, snapshot.timestamp)) {
    return {
      kind: "lapsed",
      line: keeper ? lapsedLine : "Rebalance order lapsed · it fills nothing until it is closed",
      detail: keeper ? "Vault A's rebalance order lapsed. The keeper closes it and opens a new one on its next run." : null,
    };
  }
  const gap = spotGap(snapshot.market, v);
  if (gap !== null) {
    return {
      kind: "gap",
      line: "Rebalance order held · price gap",
      detail: keeper
        ? "No solver can settle vault A's rebalance order while " + gapDetail(gap, v) +
          ". The keeper closes it on its next run and opens a new one once they are close again, usually within minutes."
        : null,
    };
  }
  return { kind: "resting", line: "Rebalance order resting", detail: null };
}

/** Why the keeper rests no order: a short tag for every status line and the full explanation for the keeper card. */
export type KeeperHold = { tag: string; detail: string };

/**
 * Why the keeper rests no order on vault A of a pair it runs, or null: the same two holds as driftReason in
 * agents/src/keeper.ts. Its band follows the price, so inside the position range the only hold is a pool spot too far
 * from the reference, which clears within minutes as the reference catches up.
 */
export function keeperHold(snapshot: Pick<PairSnapshot, "keeper" | "tradingOpen" | "market" | "vaults">): KeeperHold | null {
  const v = snapshot.vaults[0];
  if (!snapshot.keeper || !snapshot.tradingOpen || !v || !snapshot.market || v.phase !== "Active" || v.paused || v.expired) return null;
  // An open order (until the keeper's next run closes it) is described by openOrder.
  if (v.flowOpen) return null;
  const { referenceTick } = snapshot.market;
  const gap = spotGap(snapshot.market, v);
  if (gap !== null) {
    return {
      tag: "price gap",
      detail: gapDetail(gap, v) + ". The keeper opens a new order once they are close again, usually within minutes",
    };
  }
  if (referenceTick < v.positionLower || referenceTick >= v.positionUpper) {
    return {
      tag: "price outside the vault's range",
      detail: `the reference tick ${referenceTick} is outside the vault's position range (${v.positionLower} to ${v.positionUpper}). The keeper opens a new order once the price is back inside it`,
    };
  }
  return null;
}
