"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceSession } from "@/lib/client";
import { txUrl } from "@/lib/chain";
import { formatTimestamp } from "@/lib/format";
import type { RunsPage } from "@/lib/workspace-history";
import { readHistoricalRun } from "@/lib/workspace-history-receipt";
import type { ConfirmedRun, RunDeployment } from "@/lib/workspace-run";
import { VaultExchange } from "./vault-exchange";
import { startVisibleInterval } from "./use-visible-interval";
import styles from "./run-rebalance.module.css";

type HistoryRow = RunsPage["rows"][number];
type Context = { session: WorkspaceSession; deployment: RunDeployment };
const blockLabel = (block: string | bigint) => BigInt(block).toLocaleString("en-US");

function ReceiptFills({ row, session, deployment }: Context & { row: HistoryRow }) {
  const [result, setResult] = useState<ConfirmedRun | null>();
  useEffect(() => {
    let active = true;
    readHistoricalRun(session.client, row, session.account, deployment)
      .then(run => { if (active) setResult(run); })
      .catch(() => { if (active) setResult(null); });
    return () => { active = false; };
  }, [row, session, deployment]);
  if (!result) return <p role="status">{result === undefined ? "Verifying both vault fills…" :
    "The fills could not be verified. Inspect the receipt on Blockscout."}</p>;
  return <VaultExchange flow={result.flow} settled pending={false}
    note={"Verified from your receipt in block " + blockLabel(result.block) + "."} />;
}

export function WorkspaceHistory({ session, deployment, recent }: Context & { recent?: ConfirmedRun }) {
  const [page, setPage] = useState<RunsPage & { appended: boolean }>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [selectedId, select] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const remainingChecks = useRef(5);
  const caller = session.account;

  const read = useCallback(async (previous?: RunsPage) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      async function fetchPage(cursor?: string | null): Promise<RunsPage> {
        const params = new URLSearchParams({ caller });
        if (cursor) params.set("cursor", cursor);
        const response = await fetch("/api/workspace-runs?" + params, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw Error("Unavailable history");
        return response.json();
      }
      let next = await fetchPage(previous?.nextCursor);
      const differentSource = previous && (previous.index.source !== next.index.source ||
        previous.index.deployment !== next.index.deployment);
      const replacedBlock = previous?.rows.some(old => next.rows.some(row =>
        (old.id === row.id || old.blockNumber === row.blockNumber) && old.blockHash !== row.blockHash));
      if (differentSource || replacedBlock) {
        // Discard any verified selection as soon as the next page contradicts it.
        if (controller.signal.aborted) return;
        select(undefined);
        setPage(undefined);
        next = await fetchPage();
        previous = undefined;
      }
      if (controller.signal.aborted) return;
      if (previous) {
        const seen = new Set(previous.rows.map(row => row.id));
        next = { ...next, rows: [...previous.rows, ...next.rows.filter(row => !seen.has(row.id))],
          index: { ...next.index, coveredThrough: previous.index.coveredThrough,
            state: previous.index.state === "partial" ? "partial" : next.index.state } };
      } else select(undefined);
      setPage({ ...next, appended: !!previous });
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) { request.current = null; setLoading(false); }
    }
  }, [caller]);

  useEffect(() => {
    remainingChecks.current = 5;
    void read();
    return () => request.current?.abort();
  }, [read, recent?.hash]);

  const waiting = !!recent && !page?.rows.some(row =>
    row.transactionHash === recent.hash && row.logIndex === String(recent.logIndex));
  useEffect(() => {
    // Leave the user on their receipt or older page while the current run is indexing.
    if (!waiting || selectedId || page?.appended || remainingChecks.current === 0) return;
    const stop = startVisibleInterval(() => {
      if (request.current) return;
      void read();
      if (--remainingChecks.current === 0) stop();
    }, 15_000);
    return stop;
  }, [waiting, recent?.hash, selectedId, page?.appended, read]);

  return <section className={styles.history} aria-label="Rebalance history">
    <header><h2>Rebalance history</h2>
      <button className={styles.retry} onClick={() => void read()} disabled={loading}>Refresh</button></header>
    <div aria-busy={loading}>
      <p role="status">{loading ? "Reading rebalance history…" : failed ?
        "History is unavailable. Refresh to try again." : page && !page.rows.length ?
        "No matching rebalances in the returned history." : ""}</p>
      {page && <p className={styles.coverage}>
        {page.index.source === "blockscout" ? "Blockscout" : "Subgraph"} · Blocks {blockLabel(page.index.coveredFrom)}–{blockLabel(page.index.coveredThrough)}
        {page.index.indexedBlock !== null && " · Indexed through block " + blockLabel(page.index.indexedBlock)}
        {page.index.state === "partial" && " · Partial history"}
        {page.index.state === "catching-up" && " · Index catching up"}
      </p>}
      {waiting && <p role="status">Your latest receipt is confirmed. Waiting for it to appear in history.</p>}
      {!!page?.rows.length && <ol className={styles.historyRows}>
        {page.rows.map(row => <li key={row.id}>
          <div className={styles.historyRow}><div>
            <strong>Block {blockLabel(row.blockNumber)}</strong>
            <small>{formatTimestamp(BigInt(row.timestamp))} · {row.transactionHash.slice(0, 8)}…{row.transactionHash.slice(-6)}</small>
          </div><div className={styles.historyActions}>
            <button className={styles.retry} aria-expanded={selectedId === row.id}
              onClick={() => select(selectedId === row.id ? undefined : row.id)}>
              {selectedId === row.id ? "Close fills" : "View fills"}
            </button>
            <a href={txUrl(row.transactionHash)} target="_blank" rel="noreferrer"
              aria-label={"View transaction " + row.transactionHash + " on Blockscout"}>Blockscout ↗</a>
          </div></div>
          {selectedId === row.id && <ReceiptFills key={row.blockHash} row={row} session={session} deployment={deployment} />}
        </li>)}
      </ol>}
    </div>
    {page?.nextCursor && <button className={styles.retry} onClick={() => void read(page)} disabled={loading}>Load more</button>}
  </section>;
}
