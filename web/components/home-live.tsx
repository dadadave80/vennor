"use client";

import Link from "next/link";
import type { Address as Hex } from "viem";
import styles from "@/app/cover.module.css";
import { homeCtas, homeLpPair, type HomeRole, homeRoles, type PairFlags, type RoleCta } from "@/lib/home-roles";
import { tokenLabel } from "@/lib/labels";
import { workspaceRoles } from "@/lib/workspace-roles";
import { Address } from "./address";
import { usePair } from "./pair-store";

function useHomeCtas(flags: PairFlags) {
  const trading = usePair("trading");
  const lpPair = homeLpPair(trading.snapshot, flags);
  const lp = usePair(lpPair);
  return homeCtas(
    { trading: trading.snapshot, lp: lp.snapshot, lpPair },
    flags,
    { trading: trading.error !== null, lp: lp.error !== null },
  );
}

function Cta({ role, cta, className = styles.roleLink }: { role: HomeRole; cta: RoleCta; className?: string }) {
  return <>
    <p className={styles.reason} role={cta.label === "Checking…" ? "status" : undefined}>{cta.reason}</p>
    {cta.label === "Checking…"
      ? <span className={className} data-pending="true" aria-hidden="true">{cta.label}</span>
      : <Link className={className} href={cta.href} prefetch={false} data-actionable={cta.label === "Try it"}>
        {cta.label}<span className="sr-only"> as {workspaceRoles[role].name.toLowerCase()}</span> <span aria-hidden="true">→</span>
      </Link>}
  </>;
}

/** The feature strip's LP link, held to the same live capability as the LP role card; the card below says why. */
export function MandateLink({ flags }: { flags: PairFlags }) {
  const cta = useHomeCtas(flags).lp;
  if (cta.label === "Checking…") return <span className={styles.reviewLink} data-pending="true" aria-hidden="true">{cta.label}</span>;
  return (
    <Link className={styles.reviewLink} href={cta.href} prefetch={false}>
      {cta.label === "Try it" ? "Subscribe to a vault" : "Watch a recorded rebalance"} <span aria-hidden="true">→</span>
    </Link>
  );
}

export function RoleCards({ flags }: { flags: PairFlags }) {
  const ctas = useHomeCtas(flags);
  const read = usePair("trading").snapshot !== null;
  const watchOnly = read && homeRoles.every((role) => ctas[role].label === "Watch it");
  return <>
  {watchOnly && <p className={styles.reason} role="status">
    None of these roles can act on the live pair right now. Each card says why, read from the chain, and links to a
    recording of the same step.
  </p>}
  <ul className={styles.roles}>
    {homeRoles.map((role) => <li key={role}>
      <h3>{workspaceRoles[role].name}</h3>
      <p>{workspaceRoles[role].detail}</p>
      <Cta role={role} cta={ctas[role]} />
    </li>)}
  </ul>
  </>;
}

export function LiveContracts({ contracts, tokens }: {
  contracts: { label: string; address: Hex; source: boolean }[];
  tokens: readonly Hex[];
}) {
  const { snapshot } = usePair("trading");
  const rows = [
    ...contracts,
    ...tokens.map((address, i) => ({
      label: snapshot ? tokenLabel(snapshot.symbols, i === 0 ? 0 : 1) + " demo token" : "Demo token",
      address,
      source: true,
    })),
  ];
  return <ul className={styles.contracts} aria-label="Contracts behind the live pair">
    {rows.map((row) => <li key={row.address}><Address value={row.address} label={row.label} source={row.source} /></li>)}
  </ul>;
}
