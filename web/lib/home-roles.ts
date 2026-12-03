import type { PairSnapshot } from "./pair-observer";
import { capabilities, type PairKey, pairForRole, type WorkspaceRole } from "./workspace-roles";

export const homeRoles = ["lp", "trader", "solver", "curator"] as const satisfies readonly WorkspaceRole[];
export type HomeRole = (typeof homeRoles)[number];
export type PairFlags = { hasFaucet: boolean; hasCohort: boolean; hasKeeper: boolean };
export type RoleCta = { label: "Try it" | "Watch it" | "Checking…"; href: string; reason: string };

const unreadable = "Current chain state could not be verified.";
const checking = "Checking the live pair…";

/** The pair the LP card reads: the cohort once the trading pair stops taking deposits. */
export function homeLpPair(trading: PairSnapshot | null, flags: PairFlags): PairKey {
  return pairForRole("lp", undefined, {
    hasCohort: flags.hasCohort,
    tradingDepositsOpen: trading ? trading.vaults.some((v) => v.depositsOpen) : undefined,
  });
}

/** "Try it" only where capabilities() marks the role actionable; otherwise "Watch it" with the reason. */
export function homeCtas(
  pairs: { trading: PairSnapshot | null; lp: PairSnapshot | null; lpPair: PairKey },
  flags: PairFlags,
  failed: { trading?: boolean; lp?: boolean } = {},
): Record<HomeRole, RoleCta> {
  const trading = capabilities(pairs.trading, { pair: "trading", ...flags, keeperHealthy: pairs.trading?.keeper?.healthy });
  const lp = capabilities(pairs.lp, { pair: pairs.lpPair, ...flags }).lp;
  const cta = (role: HomeRole, capability = trading[role], snapshot = pairs.trading, error = failed.trading): RoleCta =>
    !snapshot && !error && role !== "curator"
      ? { label: "Checking…", href: capability.watch.href, reason: checking }
      : capability.actionable
      ? { label: "Try it", href: `/workspace?role=${role}${pairs.lpPair === "cohort" && role === "lp" ? "&pair=cohort" : ""}`, reason: capability.reason }
      : { label: "Watch it", href: capability.watch.href, reason: !snapshot && error && role !== "curator" ? unreadable : capability.reason };
  return {
    lp: cta("lp", lp, pairs.lp, failed.lp),
    trader: cta("trader"),
    solver: cta("solver"),
    curator: cta("curator"),
  };
}
