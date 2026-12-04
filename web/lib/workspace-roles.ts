import { formatTimestamp as utc } from "./format";
import { keeperHold, openOrder } from "./keeper-order";
import type { PairSnapshot } from "./pair-observer";

export const workspaceRoles = {
  lp: { name: "Liquidity provider", title: "Your share of the vault", detail: "See both assets behind your shares, preview a withdrawal, or subscribe when a pair takes deposits." },
  curator: { name: "Curator", title: "Set the terms of the rebalance", detail: "Choose the inventory change and price floor. The vault checks the range, deadline and spending limit you authorize." },
  trader: { name: "Trader", title: "Trade against the pool", detail: "Preview a swap through Uniswap v4. An eligible resting vault order can supply part of what you buy." },
  solver: { name: "Solver", title: "Settle the remaining inventory", detail: "Open a curator’s invitation, quote for the remaining inventory and settle an accepted offer against the vault’s limits." },
  activity: { name: "Activity", title: "Trace an execution", detail: "Inspect the transactions and events behind a vault’s position." },
} as const;
export type WorkspaceRole = keyof typeof workspaceRoles;
export function workspaceRole(input: unknown): WorkspaceRole {
  return typeof input === "string" && Object.hasOwn(workspaceRoles, input) ? input as WorkspaceRole : "lp";
}

export const pairKeys = ["trading", "cohort"] as const;
export type PairKey = (typeof pairKeys)[number];
export function pairKey(input: unknown): PairKey | undefined {
  return pairKeys.find((key) => key === input);
}

export const cohortExplainer = "Open cohort: a deposit-only pair so you can try subscribe and withdraw. Trading happens on the main pair.";

/** Only the LP role may use the cohort; it defaults there once the trading pair stops taking deposits. */
export function pairForRole(
  role: WorkspaceRole,
  requested?: PairKey,
  pairs: { hasCohort?: boolean; tradingDepositsOpen?: boolean } = {},
): PairKey {
  if (role !== "lp" || !pairs.hasCohort) return "trading";
  return requested ?? (pairs.tradingDepositsOpen === false ? "cohort" : "trading");
}

export type Capability = { actionable: boolean; reason: string; watch: { href: string; label: string } };
export type CapabilityContext = {
  pair: PairKey;
  hasFaucet: boolean;
  hasCohort: boolean;
  hasKeeper: boolean;
  includeOpeningSwap?: boolean;
  keeperHealthy?: boolean;
  /** Set once the connected wallet's share balance is known. */
  holdsShares?: boolean;
};

const replay = { href: "/replay/flow", label: "Watch it happen" };
const solvers = { href: "/replay/solver", label: "Watch two solvers compete" };

/** A first swap needs active liquidity and both vaults to pass the hook's opening checks. */
export function canOpenTrading(vaults: readonly Pick<PairSnapshot["vaults"][number], "phase" | "openable" | "expired">[]) {
  return vaults.length === 2 && vaults.some(v => v.phase === "Active" && v.openable) &&
    vaults.every(v => v.phase === "Closed" || (v.phase === "Setup" ? v.expired : v.phase === "Active" && v.openable));
}

function depositClose(snapshot: PairSnapshot) {
  return Math.min(...snapshot.vaults.map((v) => Number(v.depositClose)));
}

/** Why a pair takes no deposits right now; never names a close time that is still ahead. */
function noDeposits(snapshot: PairSnapshot, where: string) {
  const close = depositClose(snapshot);
  if (snapshot.timestamp >= close) return `Deposits on ${where} closed ${utc(close)}.`;
  if (snapshot.vaults.some((v) => v.phase === "Setup" && v.supply === "0")) return "Deposits open once the operator seeds the vaults.";
  return `Deposits on ${where} have closed.`;
}

function lpCapability(snapshot: PairSnapshot, ctx: CapabilityContext): Capability {
  const subscribe = snapshot.vaults.some((v) => v.depositsOpen);
  const exit = ctx.holdsShares === true && snapshot.vaults.some((v) => v.phase !== "Closed");
  const actionable = subscribe || exit;
  const tokens = subscribe && ctx.hasFaucet ? " Get demo tokens from the faucet first." : "";
  if (ctx.pair === "cohort") {
    return {
      actionable,
      watch: replay,
      reason: actionable
        ? "Subscribe and withdraw in kind. This pair is deposit-only; trading happens on the main pair." + tokens
        : noDeposits(snapshot, "the open cohort"),
    };
  }
  if (actionable) {
    return {
      actionable,
      watch: replay,
      reason: subscribe
        ? `Subscribe until ${utc(depositClose(snapshot))}, or withdraw in kind.` + tokens
        : "Withdraw your shares in kind.",
    };
  }
  return {
    actionable,
    watch: replay,
    reason: noDeposits(snapshot, "the trading pair") + (ctx.hasCohort ? " Try subscribe and withdraw on the open cohort." : ""),
  };
}

export function capabilities(
  snapshot: PairSnapshot | null,
  ctx: CapabilityContext,
): Record<WorkspaceRole, Capability> {
  const curator: Capability = {
    actionable: false,
    reason: "Curator actions need the vault's curator key. Any wallet can preview what a curator signs.",
    watch: solvers,
  };
  const activity: Capability = { actionable: true, reason: "Read-only: trace the transactions behind each vault.", watch: replay };
  if (!snapshot) {
    const reason = "Reading the pair from chain.";
    return {
      lp: { actionable: false, reason, watch: replay },
      trader: { actionable: false, reason, watch: replay },
      solver: { actionable: false, reason, watch: solvers },
      curator,
      activity,
    };
  }
  const cohort = ctx.pair === "cohort";
  const mainPair = "Trading happens on the main pair.";
  const trader: Capability = cohort
    ? { actionable: false, reason: mainPair, watch: replay }
    : snapshot.tradingOpen
    ? {
      actionable: true,
      reason: ctx.hasFaucet ? "Trading is open. Get demo tokens from the faucet, then swap." : "Trading is open. Swap with the demo tokens you hold.",
      watch: replay,
    }
    : ctx.includeOpeningSwap && canOpenTrading(snapshot.vaults)
    ? { actionable: true, reason: "The first swap opens trading.", watch: replay }
    : { actionable: false, reason: "Trading not yet opened by the operator.", watch: replay };
  const keeperDown = ctx.keeperHealthy === false;
  const expired = snapshot.vaults.every((v) => v.expired);
  const hold = cohort ? null : keeperHold(snapshot);
  // The keeper's order on vault A when it cannot take a solver quote: nothing left to fill, lapsed or held by a price gap.
  const order = cohort || !snapshot.keeper ? null : openOrder(snapshot, 0);
  const stuck = order && order.kind !== "resting" ? order : null;
  if (trader.actionable && stuck && stuck.kind !== "gap") {
    trader.reason += (stuck.kind === "filled" ? " The rebalance order can fill nothing more" : " The rebalance order lapsed") +
      ", so swaps use the pool curve until the keeper replaces it on its next run.";
  }
  const solver: Capability = {
    actionable: !cohort && snapshot.tradingOpen && !expired && ctx.hasKeeper && !keeperDown && !hold,
    watch: solvers,
    reason: cohort
      ? mainPair
      : !snapshot.tradingOpen
      ? "Trading not yet opened by the operator."
      : expired
      ? "The vault mandates have expired, so no new rebalance requests open."
      : !ctx.hasKeeper
      ? "No open request right now."
      : keeperDown
      ? "The keeper is offline, so requests aren't being awarded."
      : hold
      ? "No rebalance request right now: " + hold.tag + "."
      : stuck
      ? stuck.line + "."
      : "Quote on an open request. The keeper awards the best valid quote.",
  };
  return { lp: lpCapability(snapshot, ctx), trader, solver, curator, activity };
}

/** The honest one-paragraph state of a pair, for the banner above the role tabs. */
export function pairStatus(snapshot: PairSnapshot, { includeOpeningSwap = false, includeSubscriptions = true, includeTradingState = true } = {}) {
  const vaults = snapshot.vaults;
  const lines: string[] = [];
  if (snapshot.pair === "cohort") lines.push(cohortExplainer);
  if (vaults.some((v) => v.phase === "Closed")) lines.push("The vaults have closed.");
  else if (vaults.every((v) => v.expired)) {
    lines.push(`The vault mandates expired ${utc(Math.min(...vaults.map((v) => Number(v.expiry))))}.`);
  }
  if (snapshot.pair !== "cohort") {
    if (!snapshot.tradingOpen && includeOpeningSwap && canOpenTrading(vaults)) lines.push("The first swap opens trading.");
    else if (includeTradingState) lines.push(snapshot.tradingOpen ? "Trading is open." : "Trading has not been opened by the operator.");
  }
  if (includeSubscriptions) {
    const close = depositClose(snapshot);
    if (vaults.some((v) => v.depositsOpen)) lines.push(`Subscriptions are open until ${utc(close)}.`);
    else if (snapshot.timestamp >= close) lines.push(`Subscriptions closed ${utc(close)}.`);
    else if (vaults.some((v) => v.phase === "Setup" && v.supply === "0")) lines.push("The vaults are waiting for the operator's seed deposit.");
    else lines.push("Subscriptions have closed.");
  }
  const orders = new Set(vaults.flatMap((_, i) => {
    const order = openOrder(snapshot, i);
    return !order ? [] : order.kind === "resting" ? ["A rebalance order is resting in the pool."] : [order.line + "."];
  }));
  lines.push(...orders);
  const hold = snapshot.pair === "cohort" ? null : keeperHold(snapshot);
  if (hold) lines.push("No rebalance order right now: " + hold.tag + ".");
  if (vaults.some((v) => v.paused)) lines.push("Management is paused on at least one vault.");
  const keeper = snapshot.keeper;
  if (keeper?.healthy === false) {
    lines.push(keeper.lastActionAt ? `Keeper offline; last seen ${utc(keeper.lastActionAt)}.` : "Keeper offline.");
  }
  return lines.join(" ");
}
