const WAD = 10n ** 18n;

/**
 * The flow the demo keeper rests on vault A (agents/src/keeper.ts), mirrored by script/DemoLifecycle.s.sol. The terms,
 * with a random nonce so the request is the curator's, also price the vault B request of
 * web/scripts/rehearse-fork-workspace.mjs --public-room.
 *
 * Its band follows the price: the centre is the reference price at signing rounded down to centreStep, the band is
 * the centre ± 0.5%, and the minimum output is 99.5% of the sale's value at the centre. A solver settlement is marked
 * at the reference inside that band, so it costs the vault at most about 1% of the notional (2 × 0.5%), and
 * maxActionCost caps every settlement on chain whatever the quote.
 */
export const keeperRecipe = {
  sellAmount: 2n * WAD,
  ttl: 3600n,
  /** 0.0001 of token1 per token0: about one tick near a price of 1. */
  centreStep: 10n ** 14n,
  /** The band is the centre ± centre / bandDivisor (0.5%). */
  bandDivisor: 200n,
  /** The minimum output, in basis points of the sale's value at the centre. */
  floorBps: 9950n,
  /** The signed cap on one settlement's charge to the budget: 0.025 token1. */
  maxActionCost: WAD / 40n,
  /** Sell the token whose idle balance is worth more than this share of the vault, whatever the price. */
  idleSwitchBps: 2000n,
  /** Report a problem once total idle comes within this many basis points of the mandate's maxIdleBps. */
  idleMarginBps: 500n,
} as const;

/** The centre of the band the keeper signs around a reference price. */
export function keeperCentre(priceWad: bigint) {
  return priceWad - priceWad % keeperRecipe.centreStep;
}

/** The signed price band and minimum output of a keeper flow around `centre`. */
export function keeperTerms(centre: bigint, sellToken0: boolean, sellAmount: bigint) {
  const r = keeperRecipe;
  if (centre <= 0n) throw Error("keeper-centre-zero");
  return {
    minPriceWad: centre - centre / r.bandDivisor,
    maxPriceWad: centre + centre / r.bandDivisor,
    minBuyAmount: sellToken0
      ? sellAmount * centre * r.floorBps / (10_000n * WAD)
      : sellAmount * WAD * r.floorBps / (10_000n * centre),
  };
}

/**
 * Every centre a keeper flow opened at `priceWad` (the vault's Flow.priceWad, its reference at the open) can have
 * been signed around, nearest first. The clearinghouse opens a flow only while its reference is inside the signed
 * band, so the centre is within 0.5% of that price; the search covers 1%.
 */
export function keeperCentres(priceWad: bigint) {
  const step = keeperRecipe.centreStep, base = keeperCentre(priceWad), reach = priceWad / 100n;
  const out = [base];
  for (let k = 1n; k * step <= reach; k++) {
    out.push(base + k * step);
    if (base - k * step > 0n) out.push(base - k * step);
  }
  return out;
}

type Uint = bigint | string | number;
/** True when an intent was signed with the keeper recipe: nonce equal to validAfter, one hour, a recipe band and floor. */
export function isKeeperRecipe(intent: {
  nonce: Uint; validAfter: Uint; deadline: Uint; minPriceWad: Uint; maxPriceWad: Uint;
  sellToken0: boolean; sellAmount: Uint; minBuyAmount: Uint;
}) {
  try {
    if (String(intent.nonce) !== String(intent.validAfter)) return false;
    if (BigInt(intent.deadline) - BigInt(intent.validAfter) !== keeperRecipe.ttl) return false;
    const min = BigInt(intent.minPriceWad), max = BigInt(intent.maxPriceWad), centre = (min + max) / 2n;
    if (centre <= 0n || centre % keeperRecipe.centreStep !== 0n) return false;
    const terms = keeperTerms(centre, intent.sellToken0, BigInt(intent.sellAmount));
    return terms.minPriceWad === min && terms.maxPriceWad === max && terms.minBuyAmount === BigInt(intent.minBuyAmount);
  } catch {
    return false;
  }
}

/**
 * The side of the keeper's next flow. A public fill takes swaps off the curve on the order's own side, so the order
 * sells the token that is rich (token0 above tick 0), absorbing the buyers who push the price further from 1 and
 * leaving the curve to the trades that bring it back. Before that, a token whose idle balance is worth more than
 * idleSwitchBps of the vault is sold whatever the price, so idle never drifts up to maxIdleBps.
 * Values are in token1 atoms at the reference; idle is the vault's ERC-20 balance with no flow open.
 */
export function keeperSellsToken0(view: {
  referenceTick: number; referencePriceWad: bigint; idle: readonly [bigint, bigint]; assets: readonly [bigint, bigint];
}) {
  const p = view.referencePriceWad;
  const total = view.assets[0] * p / WAD + view.assets[1];
  const idle0 = view.idle[0] * p / WAD, idle1 = view.idle[1];
  const heavy = total * keeperRecipe.idleSwitchBps / 10_000n;
  if (idle0 > heavy || idle1 > heavy) return idle0 >= idle1;
  return view.referenceTick > 0;
}
