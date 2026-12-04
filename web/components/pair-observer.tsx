"use client";

import Link from "next/link";
import { type ReactNode, useState } from "react";
import { blockUrl } from "@/lib/chain";
import { formatAmount, formatBps, formatDecimal, formatTimestamp, vaultShareBps } from "@/lib/format";
import { keeperHold, openOrder } from "@/lib/keeper-order";
import type { PairSnapshot } from "@/lib/pair-observer";
import type { PairKey } from "@/lib/workspace-roles";
import { Address, ExplorerContext } from "./address";
import { usePair } from "./pair-store";
import { useVisibleInterval } from "./use-visible-interval";
import styles from "./pair-observer.module.css";

/** The keeper runs as a GitHub Action every 5 minutes. */
const keeperCadence = "The keeper runs every 5 minutes, though GitHub sometimes starts a run late. It keeps a rebalance order resting and awards the best valid solver quote, usually 5 to 10 minutes after the first valid quote.";

function status(snapshot: PairSnapshot, index: number) {
  const v = snapshot.vaults[index]!;
  if (v.phase === "Closed") return "Cohort closed";
  if (v.expired) return "Mandate expired";
  if (v.paused) return "Management paused";
  if (v.depositsOpen) return "Subscriptions open";
  if (v.phase === "Setup") {
    if (v.supply === "0") return "Awaiting the cohort seed";
    return v.consentLive
      ? "Subscriptions closed · opening consent received"
      : "Subscriptions closed · awaiting curator consent";
  }
  const order = openOrder(snapshot, index);
  if (order) return order.line;
  // Only vault A carries the keeper's order.
  const hold = index === 0 ? keeperHold(snapshot) : null;
  return hold ? "No rebalance order · " + hold.tag : "Strategy active";
}

/** The keeper card's full explanation of vault A's order when it is not simply resting; the only place it appears in full. */
function keeperOrderLine(snapshot: PairSnapshot) {
  const order = openOrder(snapshot, 0);
  if (order) return order.detail;
  const hold = keeperHold(snapshot);
  return hold ? "No rebalance order is resting: " + hold.detail + "." : null;
}

function pairLine(snapshot: PairSnapshot) {
  if (snapshot.pair !== "cohort") return snapshot.tradingOpen ? "Trading has opened" : "Trading has not opened";
  const open = snapshot.vaults.filter((v) => v.depositsOpen).map((v) => Number(v.depositClose));
  return open.length
    ? `Deposit-only cohort · subscriptions open until ${formatTimestamp(Math.min(...open))}`
    : "Deposit-only cohort · subscriptions closed";
}

const keeperActions: Record<string, string> = {
  openFlow: "opened its hourly rebalance order",
  closeFlow: "closed a rebalance order",
  heartbeat: "sent its heartbeat",
  // The keeper holds the curator key, so a curator's own order comes from the same address.
  curatorOrder: "the curator posted an order from this address",
};

function ago(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago`;
}

/** chainNow is the snapshot's block timestamp, the clock the lapse check uses, so a fork running ahead of the wall clock reads right. */
function Keeper({ keeper, chainNow, Sub, publicNetwork, order }: { keeper: NonNullable<PairSnapshot["keeper"]>; chainNow: number; Sub: "h3" | "h4"; publicNetwork: boolean; order: string | null }) {
  const wei = BigInt(keeper.ethWei);
  const low = wei < 5_000_000_000_000_000n;
  return (
    <div className={styles.keeper}>
      <Sub className={styles.sub}>
        Keeper{" "}
        {(keeper.healthy !== undefined || publicNetwork) && (
          <span className={keeper.healthy === false ? styles.badge : styles.ok}>
            {keeper.healthy === undefined ? "Status unknown" : keeper.healthy ? "Running" : "Offline"}
          </span>
        )}
      </Sub>
      <p>
        {keeper.healthy !== false
          ? keeperCadence
          : low
          ? "The keeper is low on gas, so solver requests aren't being awarded until it is funded."
          : "The keeper has not sent a transaction recently, so solver requests aren't being awarded."}
      </p>
      {order && <p role="status">{order}</p>}
      <p className={styles.meta}>
        {keeper.lastActionAt
          ? <>Last seen {formatTimestamp(keeper.lastActionAt)}, {ago(chainNow - keeper.lastActionAt)}{keeper.lastAction ? `: ${keeperActions[keeper.lastAction] ?? "sent a transaction"}` : ""} · </>
          : keeper.checked
          ? "No keeper transaction yet · "
          : publicNetwork
          ? "Keeper transactions can't be checked right now · "
          : "No keeper transaction in this local fork's recent blocks yet · "}
        Balance {formatAmount(wei, 18, 4)} ETH{low ? ", below the 0.005 ETH it needs" : ""}
      </p>
      <Address value={keeper.address} label="Keeper" />
    </div>
  );
}

export function PairObserver({ pair = "trading", headingLevel = 2 }: { pair?: PairKey; headingLevel?: 2 | 3 }) {
  const Title = headingLevel === 3 ? "h3" : "h2", Sub = headingLevel === 3 ? "h4" : "h3";
  const { snapshot, error, loading, updatedAt, stale, refresh } = usePair(pair);
  const [manual, setManual] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useVisibleInterval(() => setNow(Date.now()), 1000);
  const busy = loading && (manual || !snapshot);
  const retry = () => {
    setManual(true);
    refresh().finally(() => setManual(false));
  };

  return (
    <section className={styles.panel} aria-labelledby="pair-observer-title" aria-busy={busy}>
      <div className={styles.header}>
        <Title id="pair-observer-title" className={styles.title}>Onchain pair</Title>
        <button type="button" className="outline-button" onClick={retry} disabled={busy}>
          {busy ? "Reading chain…" : "Refresh"}
        </button>
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {snapshot ? "Refresh failed. Showing the last verified block." : "Current chain state could not be verified."}{" "}
          <button type="button" onClick={retry} disabled={busy}>Retry</button>{" "}
          <Link href="/replay/flow" prefetch={false}>Watch the recorded rebalance</Link>
        </p>
      )}
      {snapshot
        ? (
          <div className={error || snapshot.stale ? styles.dim : undefined}>
            <p className={styles.network}>
              {snapshot.environment} · {pairLine(snapshot)}{" "}
              <span className="test-token-badge">Test tokens · no market price</span>
            </p>
            <div className={styles.vaults}>
              {snapshot.vaults.map((vault, index) => (
                <article key={vault.address}>
                  <Sub className={styles.sub}>
                    Vault {index === 0 ? "A" : "B"} <span>{vault.depositsOpen ? "Taking deposits" : vault.phase}</span>
                  </Sub>
                  <p className={styles.assets}>
                    {vault.assets.map((v, i) => <span key={i} title={v + " " + snapshot.symbols[i]}>{formatDecimal(v)} {snapshot.symbols[i]}</span>)}
                  </p>
                  <p>{status(snapshot, index)}</p>
                </article>
              ))}
            </div>
            {snapshot.keeper && (
              <ExplorerContext.Provider value={snapshot.publicNetwork}>
                <Keeper keeper={snapshot.keeper} chainNow={snapshot.timestamp} Sub={Sub} publicNetwork={snapshot.publicNetwork} order={keeperOrderLine(snapshot)} />
              </ExplorerContext.Provider>
            )}
            <p className={styles.provenance}>
              Verified at {snapshot.publicNetwork
                ? <a href={blockUrl(snapshot.blockHash)}>block {snapshot.blockNumber}</a>
                : <>block {snapshot.blockNumber}</>} ·{" "}
              <time dateTime={new Date(snapshot.timestamp * 1000).toISOString()}>
                {new Date(snapshot.timestamp * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC
              </time>
              {" · "}
              {snapshot.stale || stale ? <span className={styles.badge}>Stale</span> : null}{" "}
              {snapshot.stale
                ? "The latest read failed; this is the last block the server verified."
                : updatedAt !== null && <>Updated {ago((now - updatedAt) / 1000)}</>}
            </p>
          </div>
        )
        : !error && (
          <>
            <p role="status" className={styles.network}>Verifying the deployment and reading both vaults.</p>
            <div className={styles.vaults} aria-hidden="true">
              {[0, 1].map((i) => (
                <article key={i} className={styles.skeleton}>
                  <span />
                  <span />
                  <span />
                </article>
              ))}
            </div>
          </>
        )}
    </section>
  );
}

/** The manifest keeps both selectors available even when a public snapshot cannot be read. */
export function WorkspacePair({ addresses, snapshot, selected, select, children, reads, error, retry, network, pair }: {
  addresses: readonly string[]; snapshot?: PairSnapshot | null; selected: number; select?: (index: number) => void;
  children: ReactNode; reads: ReactNode; error: string | null; retry: () => void; network: string; pair: PairKey;
}) {
  return <section aria-label="Onchain pair" className={styles.workspacePair}>
    <div className={styles.pairHeading}><div><h2>{pair === "cohort" ? "Open cohort" : "Trading pair"}</h2>
      <p>{network} · Test tokens · no market price</p></div>{children}</div>
    {error && <p role="alert" className={styles.error}>{snapshot ? "Refresh failed. Showing the last verified block." : "Current chain state could not be verified."} {error}{" "}
      <button type="button" onClick={retry}>Retry pair</button>{" "}
      <Link href="/replay/flow" prefetch={false}>Watch the recorded rebalance</Link></p>}
    {snapshot && <p className={styles.pairStatus}>{pairLine(snapshot)}</p>}
    {!snapshot && !error && <p role="status" className={styles.pairStatus}>Reading both vaults…</p>}
    <div className={styles.cards}>
      {addresses.map((address, i) => {
        const name = "Vault " + (i === 0 ? "A" : "B");
        const vault = snapshot?.vaults[i];
        const content = <>
          <strong className={styles.cardTitle}><i aria-hidden="true" />{name}{select && selected === i && <span aria-hidden="true">✓</span>}</strong>
          {vault && snapshot ? <>
            {vault.assets.map((amount, j) => <span className={styles.cardBalance} key={j}>{formatDecimal(amount)} {snapshot.symbols[j]}</span>)}
            <small id={"vault-status-" + i}>{vault.depositsOpen ? "Taking deposits" : vault.phase} · {status(snapshot, i)}</small>
          </> : <span className={styles.cardPlaceholder} id={"vault-status-" + i}>{error ? "Balances unavailable" : "Reading balances…"}</span>}
        </>;
        return select ? <button type="button" className={styles.vaultCard} key={address} aria-label={name}
          aria-describedby={["vault-status-" + i, vault && "vault-amounts-" + i].filter(Boolean).join(" ")} aria-pressed={selected === i} onClick={() => select(i)}>{content}</button>
          : <article className={styles.vaultCard} key={address} aria-label={name}>{content}</article>;
      })}
    </div>
    {snapshot && <>
      <div className={styles.strips} aria-label="Share of each token held by Vault A and Vault B">
        {snapshot.symbols.map((symbol, i) => {
          const [a, b] = snapshot.vaults.map(v => v.assets[i]!);
          const share = vaultShareBps(a!, b!);
          return <div key={i} className={styles.strip} role="img" aria-label={share === null
            ? symbol + ": neither vault holds this token"
            : symbol + ": Vault A approximately " + formatBps(share) + ", Vault B approximately " + formatBps(10000 - share)}>
            <span>{symbol}</span>{share === null ? <small>Neither vault holds this token</small>
              : <span className={styles.track}><i style={{width: formatBps(share)}} /></span>}</div>;
        })}
      </div>
      <details className={styles.evidence}><summary>Vault balances and keeper details</summary>
        {snapshot.vaults.map((v, i) => <p key={v.address} id={"vault-amounts-" + i}><strong>Vault {i === 0 ? "A" : "B"}</strong>{" · "}
          {v.assets.map((amount, j) => amount + " " + snapshot.symbols[j]).join(" · ")}</p>)}
        {snapshot.keeper && <ExplorerContext.Provider value={snapshot.publicNetwork}>
          <Keeper keeper={snapshot.keeper} chainNow={snapshot.timestamp} Sub="h3" publicNetwork={snapshot.publicNetwork} order={keeperOrderLine(snapshot)} />
        </ExplorerContext.Provider>}
      </details>
    </>}
    {reads}
  </section>;
}
