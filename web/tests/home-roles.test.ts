import { expect, test } from "bun:test";
import type { PairSnapshot } from "../lib/pair-observer";
import { homeCtas, homeLpPair, type PairFlags, homeRoles } from "../lib/home-roles";

const depositClose = "1796144911";
type Vault = PairSnapshot["vaults"][number];
function snapshot(patch: Partial<PairSnapshot> = {}, v: Partial<Vault> = {}): PairSnapshot {
  const vault = {
    address: "0x25823B18694194dBf99a8de3783224d5471Fc844",
    curator: "0xDAdaDA4E8038641212262Fd94E816d4A57CDC751",
    phase: "Setup",
    depositClose,
    expiry: "1798735111",
    assets: ["100", "100"],
    supply: "100",
    consentUntil: 0,
    openable: false,
    paused: false,
    flowOpen: false,
    depositsOpen: false,
    consentLive: false,
    expired: false,
    ...v,
  } as Vault;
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
    vaults: [vault, vault],
    ...patch,
  } as PairSnapshot;
}
const flags = (patch: Partial<PairFlags> = {}): PairFlags => ({ hasFaucet: true, hasCohort: false, hasKeeper: false, ...patch });
const live = snapshot();

test("the live snapshot (Setup, deposits closed) offers no Try it, and every card gives its reason", () => {
  const f = flags();
  const ctas = homeCtas({ trading: live, lp: live, lpPair: homeLpPair(live, f) }, f);
  for (const role of homeRoles) {
    expect(ctas[role].label).toBe("Watch it");
    expect(ctas[role].href.startsWith("/workspace")).toBe(false);
    expect(ctas[role].reason.length).toBeGreaterThan(0);
  }
  expect(ctas.lp.reason).toBe("Deposits on the trading pair closed 2026-12-01 17:08 UTC.");
  expect(ctas.trader.reason).toBe("Trading not yet opened by the operator.");
  expect(ctas.solver.href).toBe("/replay/solver");
  expect(ctas.lp.href).toBe("/replay/flow");
});

test("the LP card moves to an open cohort and links to it", () => {
  const f = flags({ hasCohort: true });
  expect(homeLpPair(live, f)).toBe("cohort");
  expect(homeLpPair(null, f)).toBe("trading");
  const cohort = snapshot({ pair: "cohort", timestamp: Number(depositClose) - 3600 }, { depositsOpen: true });
  const ctas = homeCtas({ trading: live, lp: cohort, lpPair: "cohort" }, f);
  expect(ctas.lp).toMatchObject({ label: "Try it", href: "/workspace?role=lp&pair=cohort" });
  expect(ctas.trader.label).toBe("Watch it");
});

test("an open pair with a healthy keeper invites traders and solvers, never curators", () => {
  const active = snapshot(
    { tradingOpen: true, keeper: { address: "0x0000000000000000000000000000000000000001", ethWei: "1", healthy: true } },
    { phase: "Active" },
  );
  const f = flags({ hasKeeper: true });
  const ctas = homeCtas({ trading: active, lp: active, lpPair: "trading" }, f);
  expect(ctas.trader).toMatchObject({ label: "Try it", href: "/workspace?role=trader" });
  expect(ctas.solver).toMatchObject({ label: "Try it", href: "/workspace?role=solver" });
  expect(ctas.curator.label).toBe("Watch it");
  const offline = snapshot({ tradingOpen: true, keeper: { address: "0x0000000000000000000000000000000000000001", ethWei: "1", healthy: false } }, { phase: "Active" });
  expect(homeCtas({ trading: offline, lp: offline, lpPair: "trading" }, f).solver).toMatchObject({
    label: "Watch it",
    reason: "The keeper is offline, so requests aren't being awarded.",
  });
  expect(homeCtas({ trading: active, lp: active, lpPair: "trading" }, flags()).solver.label).toBe("Watch it");
});

test("an unreadable pair says so instead of promising an action", () => {
  const ctas = homeCtas({ trading: null, lp: null, lpPair: "trading" }, flags(), { trading: true, lp: true });
  for (const role of homeRoles) expect(ctas[role].label).toBe("Watch it");
  expect(ctas.trader.reason).toBe("Current chain state could not be verified.");
  expect(ctas.curator.reason).toContain("curator key");
  expect(homeCtas({ trading: null, lp: null, lpPair: "trading" }, flags()).trader).toMatchObject({ label: "Checking…", reason: "Checking the live pair…" });
});
