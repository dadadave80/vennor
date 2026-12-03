"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Address as Hex20, isAddressEqual } from "viem";
import { formatTimestamp } from "@/lib/format";
import { describeGroup, groupActivity, type PairActivity } from "@/lib/pair-activity";
import { pairStatus } from "@/lib/workspace-roles";
import { Address, ExplorerContext, TxHash } from "./address";
import { usePair } from "./pair-store";
import { useVisibleInterval } from "./use-visible-interval";
import styles from "./pair-observer.module.css";

type Feed = PairActivity & { decimals: readonly [number, number]; publicNetwork: boolean };
const unavailable = "Recent activity could not be read. Try again shortly.";

function sourceLine(feed: Feed) {
  if (feed.source === "rpc") {
    return feed.publicNetwork
      ? `Explorer unavailable: showing the last ~1.4 h only (from block ${feed.coveredFrom?.toLocaleString("en-US")}).`
      : `Showing the last 5,000 blocks of this chain (from block ${feed.coveredFrom?.toLocaleString("en-US")}).`;
  }
  return feed.coveredFrom === null
    ? "From the Blockscout explorer index, since the pair was deployed."
    : `From the Blockscout explorer index, from block ${feed.coveredFrom.toLocaleString("en-US")}.`;
}

/** The trading pair's onchain history, read without a wallet. */
export function PublicActivity({ vault, headingLevel = 2 }: { vault?: Hex20; headingLevel?: 2 | 3 }) {
  const Title = headingLevel === 3 ? "h3" : "h2";
  const { snapshot } = usePair("trading");
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const response = await fetch("/api/pair-activity" + (vault ? "?vault=" + vault : ""));
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || !Array.isArray(body.rows)) {
        throw Error(typeof body?.error === "string" ? body.error : unavailable);
      }
      if (id !== seq.current) return;
      setFeed(body as Feed);
      setError("");
    } catch (e) {
      if (id === seq.current) setError(e instanceof Error && !(e instanceof TypeError) ? e.message : unavailable);
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [vault]);
  useEffect(() => {
    setFeed(null);
    void load();
  }, [load]);
  useVisibleInterval(() => {
    if (!loading) void load();
  }, 60_000);

  const tokens = { decimals: feed?.decimals ?? [18, 18] as const, symbols: snapshot?.symbols ?? [] };
  const vaultName = (address: Hex20) => {
    const i = snapshot?.vaults.findIndex((v) => isAddressEqual(v.address, address)) ?? -1;
    return i === 0 ? "Vault A" : i === 1 ? "Vault B" : address.slice(0, 6) + "…" + address.slice(-4);
  };
  const noFills = snapshot && !snapshot.tradingOpen && feed && !feed.rows.some((r) => r.event === "OrderFilled");
  const groups = feed ? groupActivity(feed.rows) : [];

  return (
    <section className="journey-card" aria-labelledby="public-activity-title" aria-busy={loading}>
      <div className={styles.header + " " + styles.activityHeader}>
        <Title id="public-activity-title" className={styles.title}>Onchain activity</Title>
        <button type="button" className="outline-button" onClick={() => void load()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {error && <p role="alert">{feed ? "Refresh failed. Showing the last rows read. " : ""}{error}</p>}
      {feed
        ? (
          <div className={error ? styles.dim : undefined}>
            <p className={styles.source}>{sourceLine(feed)}</p>
            {noFills && <p>No fills yet: trading on this pair has not opened.</p>}
            {groups.length
              ? (
                <ol className={styles.feed}>
                  {groups.map((row) => {
                    const { title, detail, solver } = describeGroup(row, tokens);
                    return (
                      <li key={row.txHash + (row.vault ?? "")}>
                        <strong>{title}{row.vault && !vault ? " · " + vaultName(row.vault) : ""}</strong>
                        {solver && (
                          <span>
                            <ExplorerContext.Provider value={feed.publicNetwork}>
                              <Address value={solver} label="Solver" />
                            </ExplorerContext.Provider>
                          </span>
                        )}
                        {detail && <span>{detail}</span>}
                        <span className={styles.meta}>
                          {row.timestamp ? formatTimestamp(row.timestamp) + " · " : ""}block {row.blockNumber.toLocaleString("en-US")} ·{" "}
                          <ExplorerContext.Provider value={feed.publicNetwork}>
                            <TxHash hash={row.txHash} />
                          </ExplorerContext.Provider>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )
              : (
                <>
                  {!noFills && <p>No vault events in this window yet.</p>}
                  {snapshot && <p className={styles.source}>{pairStatus(snapshot)}</p>}
                </>
              )}
          </div>
        )
        : !error && <p role="status">Reading the pair's history…</p>}
      {vault && snapshot?.publicNetwork && <p><Address value={vault} label="Vault" /></p>}
    </section>
  );
}
