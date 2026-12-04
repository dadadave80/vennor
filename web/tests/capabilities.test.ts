import { expect, test } from "bun:test";
import type { PairSnapshot } from "../lib/pair-observer";
import { capabilities, type CapabilityContext, pairForRole, pairStatus, type WorkspaceRole } from "../lib/workspace-roles";
import { flowLapsed, keeperHold, openOrder, quoteExpiry } from "../lib/keeper-order";

const depositClose = "1796144911";
const expiry = "1798735111";
type Vault = PairSnapshot["vaults"][number];
function vault(patch: Partial<Vault> = {}): Vault {
  return {
    address: "0x25823B18694194dBf99a8de3783224d5471Fc844",
    curator: "0xDAdaDA4E8038641212262Fd94E816d4A57CDC751",
    phase: "Setup",
    depositClose,
    expiry,
    assets: ["100", "100"],
    supply: "100",
    consentUntil: 0,
    openable: false,
    paused: false,
    flowOpen: false,
    depositsOpen: false,
    consentLive: false,
    expired: false,
    ...patch,
  } as Vault;
}
function snapshot(patch: Partial<PairSnapshot> = {}, v: Partial<Vault> = {}): PairSnapshot {
  return {
    pair: "trading",
    chainId: 1301,
    environment: "Unichain Sepolia · public testnet",
    publicNetwork: true,
    hook: "0x9e929181cBbEc28CACb3718B2196F552Da392Ac8",
    tradingOpen: false,
    blockNumber: "69403006",
    blockHash: "0xd3c5165d8a49eb5c522ecf8b8d4d972075ce3d5276f1665d3a4bc43dc89b0cf5",
    timestamp: Number(depositClose) + 3600,
    symbols: ["VDB", "VDA"],
    vaults: [vault(v), vault(v)],
    ...patch,
  } as PairSnapshot;
}
const ctx = (patch: Partial<CapabilityContext> = {}): CapabilityContext =>
  ({ pair: "trading", hasFaucet: true, hasCohort: false, hasKeeper: true, ...patch });
const actionable = (c: ReturnType<typeof capabilities>) =>
  (Object.keys(c) as WorkspaceRole[]).filter((role) => c[role].actionable);

const live = snapshot();
const active = snapshot({ tradingOpen: true }, { phase: "Active", flowOpen: true });
const cohort = snapshot({ pair: "cohort", timestamp: Number(depositClose) - 3600 }, { depositsOpen: true });

test("the live snapshot (Setup, deposits closed, no consent) allows only activity", () => {
  const c = capabilities(live, ctx({ hasCohort: true }));
  expect(actionable(c)).toEqual(["activity"]);
  expect(c.lp.reason).toBe("Deposits on the trading pair closed 2026-12-01 17:08 UTC. Try subscribe and withdraw on the open cohort.");
  expect(c.trader.reason).toBe("Trading not yet opened by the operator.");
  expect(c.curator.reason).toContain("curator key");
  expect(c.solver.watch.href).toBe("/replay/solver");
  expect(c.lp.watch.href).toBe("/replay/flow");
  expect(capabilities(live, ctx()).lp.reason).not.toContain("cohort");
});

test("a wallet holding shares can still withdraw after deposits close", () => {
  expect(capabilities(live, ctx({ holdsShares: true })).lp.actionable).toBe(true);
  expect(capabilities(snapshot({}, { phase: "Closed" }), ctx({ holdsShares: true })).lp.actionable).toBe(false);
});

test("the first swap needs an openable active vault and a ready peer", () => {
  const ready = vault({ phase: "Active", openable: true });
  for (const peer of [ready, vault({ phase: "Closed" }), vault({ phase: "Setup", expired: true })]) {
    const pair = snapshot({ vaults: [ready, peer] });
    expect(capabilities(pair, ctx({ includeOpeningSwap: true })).trader.actionable).toBe(true);
    expect(pairStatus(pair, { includeOpeningSwap: true })).toContain("The first swap opens trading.");
    expect(capabilities(pair, ctx({ pair: "cohort", includeOpeningSwap: true })).trader.actionable).toBe(false);
    expect(capabilities(pair, ctx()).trader.actionable).toBe(false);
    expect(pairStatus(pair)).toContain("Trading has not been opened by the operator.");
  }
  for (const peer of [vault(), vault({ phase: "Active", openable: false })]) {
    expect(capabilities(snapshot({ vaults: [ready, peer] }), ctx({ includeOpeningSwap: true })).trader.actionable).toBe(false);
  }
  expect(capabilities(snapshot({}, { phase: "Closed" }), ctx({ includeOpeningSwap: true })).trader.actionable).toBe(false);
});

test("an active pair with trading open and a keeper lets traders and solvers act", () => {
  const c = capabilities(active, ctx({ keeperHealthy: true }));
  expect(actionable(c)).toEqual(["trader", "solver", "activity"]);
  expect(c.trader.reason).toContain("faucet");
});

test("an expired pair keeps the pool tradable but opens no rebalance requests", () => {
  const expiredPair = snapshot({ tradingOpen: true, timestamp: Number(expiry) + 1 }, { phase: "Active", expired: true });
  const c = capabilities(expiredPair, ctx({ keeperHealthy: true }));
  expect(actionable(c)).toEqual(["trader", "activity"]);
  expect(c.solver.reason).toBe("The vault mandates have expired, so no new rebalance requests open.");
  expect(pairStatus(expiredPair)).toContain("The vault mandates expired 2026-12-31 16:38 UTC.");
});

test("a pair that has not reached its deposit close never claims it closed then", () => {
  const unseeded = snapshot({ pair: "cohort", timestamp: Number(depositClose) - 3600 }, { supply: "0" });
  expect(capabilities(unseeded, ctx({ pair: "cohort", hasCohort: true })).lp.reason).toBe("Deposits open once the operator seeds the vaults.");
  expect(pairStatus(unseeded)).not.toContain("closed");
  const early = snapshot({ timestamp: Number(depositClose) - 3600 }, { phase: "Active" });
  expect(capabilities(early, ctx()).lp.reason).toBe("Deposits on the trading pair have closed.");
  expect(pairStatus(early)).toContain("Subscriptions have closed.");
});

test("the cohort lets LPs subscribe but sends traders to the main pair", () => {
  const c = capabilities(cohort, ctx({ pair: "cohort", hasCohort: true }));
  expect(c.lp.actionable).toBe(true);
  expect(c.lp.reason).toStartWith("Subscribe and withdraw in kind. This pair is deposit-only; trading happens on the main pair.");
  expect(c.trader.actionable).toBe(false);
  expect(c.trader.reason).toBe("Trading happens on the main pair.");
  expect(pairStatus(cohort)).toStartWith("Open cohort:");
});

test("an offline keeper blocks the solver role and shows in the status", () => {
  const down = { ...active, keeper: { address: "0x0000000000000000000000000000000000000001", ethWei: "0", lastActionAt: Number(depositClose), healthy: false } } as PairSnapshot;
  const c = capabilities(down, ctx({ keeperHealthy: false }));
  expect(c.solver.actionable).toBe(false);
  expect(c.solver.reason).toBe("The keeper is offline, so requests aren't being awarded.");
  expect(pairStatus(down)).toContain("Keeper offline; last seen 2026-12-01 17:08 UTC.");
});

test("trading open without a keeper in the manifest gives the solver no Try it", () => {
  const c = capabilities(active, ctx({ hasKeeper: false }));
  expect(c.solver.actionable).toBe(false);
  expect(c.solver.reason).toBe("No open request right now.");
});

test("nothing but activity is actionable before the snapshot loads", () => {
  expect(actionable(capabilities(null, ctx()))).toEqual(["activity"]);
});

test("the live status paragraph is honest about what is closed", () => {
  expect(pairStatus(live)).toBe("Trading has not been opened by the operator. Subscriptions closed 2026-12-01 17:08 UTC.");
  expect(pairStatus(live, { includeSubscriptions: false })).toBe("Trading has not been opened by the operator.");
});

test("trader, solver and curator always use the trading pair", () => {
  const pairs = { hasCohort: true, tradingDepositsOpen: false };
  for (const role of ["trader", "solver", "curator", "activity"] as const) {
    expect(pairForRole(role, "cohort", pairs)).toBe("trading");
  }
  expect(pairForRole("lp", "cohort", pairs)).toBe("cohort");
  expect(pairForRole("lp", undefined, pairs)).toBe("cohort");
  expect(pairForRole("lp", "trading", pairs)).toBe("trading");
  expect(pairForRole("lp", undefined, { hasCohort: true, tradingDepositsOpen: true })).toBe("trading");
  expect(pairForRole("lp", "cohort", { hasCohort: false })).toBe("trading");
});

const keeperStatus = { address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", ethWei: "100000000000000000", healthy: true } as const;
const resting = (deadline: number, market = { referencePriceWad: String(10n ** 18n), referenceTick: 0, spotTick: 0 }) => snapshot(
  { tradingOpen: true, keeper: keeperStatus, market },
  { phase: "Active", flowOpen: deadline > 0, flowDeadline: String(deadline), maxSpotDeviation: 29, positionLower: -1200, positionUpper: 1200 },
);

test("a flow past its chain-time deadline reads as lapsed, not resting", () => {
  const now = Number(depositClose) + 3600;
  expect(flowLapsed({ flowOpen: true, flowDeadline: String(now) }, now)).toBe(false);
  expect(flowLapsed({ flowOpen: true, flowDeadline: String(now - 1) }, now)).toBe(true);
  expect(flowLapsed({ flowOpen: false, flowDeadline: String(now - 1) }, now)).toBe(false);
  const lapsed = resting(now - 464);
  expect(pairStatus(lapsed)).toContain("Rebalance order lapsed · the keeper replaces it on its next run.");
  expect(pairStatus(lapsed)).not.toContain("resting in the pool");
  expect(pairStatus(resting(now + 600))).toContain("A rebalance order is resting in the pool.");
  const c = capabilities(lapsed, ctx({ keeperHealthy: true }));
  expect(c.trader.reason).toContain("lapsed");
  expect(c.solver.reason).toContain("lapsed");
});

test("says why no order rests when the keeper holds back on drift", () => {
  const now = Number(depositClose) + 3600;
  // The band follows the price: far from 1 but inside the position range is no hold.
  expect(keeperHold(resting(0, { referencePriceWad: String(1016n * 10n ** 15n), referenceTick: 159, spotTick: 159 }))).toBeNull();
  expect(keeperHold(resting(0, { referencePriceWad: String(989n * 10n ** 15n), referenceTick: -107, spotTick: -107 }))).toBeNull();
  const outside = resting(0, { referencePriceWad: String(1127n * 10n ** 15n), referenceTick: 1200, spotTick: 1200 });
  expect(keeperHold(outside)?.detail).toContain("the reference tick 1200 is outside the vault's position range (-1200 to 1200)");
  expect(pairStatus(outside)).toContain("No rebalance order right now: price outside the vault's range.");
  const c = capabilities(outside, ctx({ keeperHealthy: true }));
  expect(c.solver.actionable).toBe(false);
  expect(c.solver.reason).toContain("price outside the vault's range");
  const gap = resting(0, { referencePriceWad: String(10n ** 18n), referenceTick: 0, spotTick: 40 });
  expect(keeperHold(gap)).toEqual({ tag: "price gap", detail: expect.stringContaining("40 ticks from its reference, more than the mandate's 29") });
  // The long explanation is for the keeper card only; the banner and solver reason carry the short tag.
  expect(pairStatus(gap)).toContain("No rebalance order right now: price gap.");
  expect(pairStatus(gap)).not.toContain("ticks from");
  expect(capabilities(gap, ctx({ keeperHealthy: true })).solver.reason).not.toContain("ticks from");
  expect(keeperHold(resting(0))).toBeNull();
  expect(keeperHold({ ...outside, keeper: undefined })).toBeNull();
  expect(keeperHold(resting(now + 600))).toBeNull();
});

// Public swaps buying all of it and a pause then resume both leave the vault reading 0 left, so neither is named.
test("an open order with nothing left reads as unable to fill, not resting and not as filled by public swaps", () => {
  const now = Number(depositClose) + 3600;
  const filled = snapshot(
    { tradingOpen: true, keeper: keeperStatus, market: { referencePriceWad: String(10n ** 18n), referenceTick: 0, spotTick: 0 } },
    { phase: "Active", flowOpen: true, flowDeadline: String(now + 600), flowRemaining: "0", maxSpotDeviation: 29, positionLower: -1200, positionUpper: 1200 },
  );
  expect(openOrder(filled, 0)?.line).toBe("Rebalance order can fill nothing more · the keeper replaces it on its next run");
  expect(openOrder(filled, 0)?.detail).toContain("public swaps bought all of it, or a pause withdrew the rest");
  expect(openOrder(filled, 1)?.line).toBe("Rebalance order can fill nothing more · it stays until it is closed");
  expect(pairStatus(filled)).toContain("Rebalance order can fill nothing more · the keeper replaces it on its next run.");
  expect(pairStatus(filled)).not.toContain("resting in the pool");
  expect(pairStatus(filled)).not.toContain("filled by public swaps");
  const c = capabilities(filled, ctx({ keeperHealthy: true }));
  expect(c.trader.reason).toContain("The rebalance order can fill nothing more, so swaps use the pool curve");
  expect(c.trader.reason).not.toContain("Public swaps bought");
  expect(c.solver.reason).toBe("Rebalance order can fill nothing more · the keeper replaces it on its next run.");
  // A filled order outranks a lapsed one; any remainder above zero still rests.
  expect(openOrder({ ...filled, timestamp: now + 601 }, 0)?.kind).toBe("filled");
  expect(openOrder({ ...filled, vaults: [{ ...filled.vaults[0]!, flowRemaining: "1" }] }, 0)?.kind).toBe("resting");
});

test("an open order with the spot past maxSpotDeviation is held, with the full reason only in its detail", () => {
  const now = Number(depositClose) + 3600;
  const held = resting(now + 600, { referencePriceWad: String(10n ** 18n), referenceTick: 0, spotTick: 140 });
  const order = openOrder(held, 0)!;
  expect(order.kind).toBe("gap");
  expect(order.line).toBe("Rebalance order held · price gap");
  expect(order.detail).toContain("140 ticks from its reference, more than the mandate's 29");
  expect(pairStatus(held)).toContain("Rebalance order held · price gap.");
  expect(pairStatus(held)).not.toContain("resting in the pool");
  expect(keeperHold(held)).toBeNull();
  for (const text of [pairStatus(held), capabilities(held, ctx({ keeperHealthy: true })).solver.reason]) {
    expect(text).not.toContain("paused");
    expect(text).not.toContain("ticks from");
  }
});

test("a keeper quote outlives two late keeper runs and never outlives its request", () => {
  const now = 1_800_000_000n;
  // Quoted just after a run: the next run (up to 20 minutes late) first sees it, the one after (again up to 20
  // minutes late) awards it, and the keeper skips a quote with under 2 minutes left.
  expect(quoteExpiry("keeper", now, now + 3600n) - now).toBeGreaterThanOrEqual(2n * (5n + 15n) * 60n + 120n);
  expect(quoteExpiry("keeper", now, now + 3600n)).toBe(now + 2700n);
  expect(quoteExpiry("keeper", now, now + 600n)).toBe(now + 600n);
  expect(quoteExpiry("public", now, now + 3600n)).toBe(now + 1200n);
  expect(quoteExpiry("invite", now, now + 3600n)).toBe(now + 180n);
});
