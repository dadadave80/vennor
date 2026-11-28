import type { InventoryConfig } from "../config";
import type { Objective, VaultSnapshot } from "../manager";

export function inventoryTarget(snapshot: VaultSnapshot, config: InventoryConfig): Objective {
  const price = BigInt(snapshot.market.priceWad);
  const base = BigInt(snapshot.assets.token0), quote = BigInt(snapshot.assets.token1);
  const wad = 10n ** 18n, bps = 10_000n;
  // Keep the unrounded token0 mark until the final conversion to atoms of the sold asset.
  const value0 = base * price, total = value0 + quote * wad;
  if (!total) return { action: "hold", reason: "empty-inventory" };
  const imbalance = value0 * bps - BigInt(config.targetBaseBps) * total;
  const sellToken0 = imbalance > 0n;
  const absolute = sellToken0 ? imbalance : -imbalance;
  if (absolute <= total * BigInt(config.toleranceBps)) {
    return { action: "hold", reason: "within-inventory-tolerance" };
  }
  const desired = absolute / (bps * (sellToken0 ? price : wad));
  const available = sellToken0 ? base : quote;
  const cap = BigInt(sellToken0 ? config.maxSellToken0 : config.maxSellToken1);
  const sellAmount = desired < cap ? desired : cap;
  if (!sellAmount || sellAmount > available) return { action: "hold", reason: "no-executable-atoms" };
  return {
    action: "propose-rebalance",
    reason: "inventory-outside-tolerance",
    lower: snapshot.position.lower,
    upper: snapshot.position.upper,
    sellToken0,
    sellAmount,
  };
}
