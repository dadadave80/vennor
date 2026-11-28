import type { RecenterConfig } from "../config";
import type { Objective, VaultSnapshot } from "../manager";

export function recenter(snapshot: VaultSnapshot, config: RecenterConfig): Objective {
  const tick = snapshot.market.referenceTick;
  const moved = Math.abs(snapshot.position.lower + snapshot.position.upper - 2 * tick);
  if (moved < config.triggerTicks * 2) return { action: "hold", reason: "within-recenter-trigger" };
  const spacing = snapshot.market.tickSpacing;
  if (config.widthTicks % spacing) return { action: "insufficient-data", reason: "width-off-grid" };
  // Round the lower boundary towards negative infinity, preserving the exact configured width.
  const lower = Math.floor((2 * tick - config.widthTicks) / (2 * spacing)) * spacing;
  const upper = lower + config.widthTicks;
  if (lower === snapshot.position.lower && upper === snapshot.position.upper) {
    return { action: "hold", reason: "range-unchanged" };
  }
  return {
    action: "propose-rebalance",
    reason: "range-center-drift",
    lower,
    upper,
    sellToken0: true,
    sellAmount: 0n,
  };
}
