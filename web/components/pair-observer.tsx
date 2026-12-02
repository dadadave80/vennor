"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { PairSnapshot } from "@/lib/pair-observer";
import styles from "./pair-observer.module.css";

function status(v: PairSnapshot["vaults"][number]) {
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
  return v.flowOpen ? "Rebalance order resting" : "Strategy active";
}

export function PairObserver() {
  const [reload, setReload] = useState(0);
  const [snapshot, setSnapshot] = useState<PairSnapshot | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    (async () => {
      const response = await fetch("/api/pair", { signal: controller.signal });
      if (!response.ok) throw Error("Current chain data unavailable.");
      const result: PairSnapshot = await response.json();
      if (!controller.signal.aborted) setSnapshot(result);
    })().catch(() => {
      if (!controller.signal.aborted) {
        setError(true);
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [reload]);

  return (
    <section className={styles.panel} aria-labelledby="pair-observer-title">
      <div className={styles.header}>
        <h2 id="pair-observer-title">Onchain pair</h2>
        <button type="button" onClick={() => setReload((v) => v + 1)} disabled={loading}>
          {loading ? "Reading chain…" : "Refresh"}
        </button>
      </div>
      {error && (
        <p role="status">
          {snapshot ? "Refresh failed. Showing the last verified block." : "Current chain state could not be verified."}{" "}
          <Link href="/replay/flow">Watch the recorded rebalance</Link>
        </p>
      )}
      {snapshot
        ? (
          <>
            <p className={styles.network}>
              {snapshot.environment} ·{" "}
              {snapshot.tradingOpen ? "Trading has opened" : "Trading has not opened"}
            </p>
            <div className={styles.vaults}>
              {snapshot.vaults.map((vault, index) => (
                <article key={vault.address}>
                  <h3>
                    Vault {index === 0 ? "A" : "B"} <span>{vault.phase}</span>
                  </h3>
                  <p className={styles.assets}>
                    {vault.assets.map((v, i) => <span key={i}>{v} {snapshot.symbols[i]}</span>)}
                  </p>
                  <p>{status(vault)}</p>
                </article>
              ))}
            </div>
            <p className={styles.provenance}>
              Verified at {snapshot.publicNetwork
                ? (
                  <a href={`https://unichain-sepolia.blockscout.com/block/${snapshot.blockHash}`}>
                    block {snapshot.blockNumber}
                  </a>
                )
                : <>block {snapshot.blockNumber}</>} ·{" "}
              <time dateTime={new Date(snapshot.timestamp * 1000).toISOString()}>
                {new Date(snapshot.timestamp * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC
              </time>
            </p>
          </>
        )
        : !error && <p role="status">Verifying the deployment and reading both vaults.</p>}
    </section>
  );
}
