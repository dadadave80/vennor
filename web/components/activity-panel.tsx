"use client";
import { useEffect, useState } from "react";
import { type Address, formatUnits, type Hash, type PublicClient } from "viem";
import type { NormalizedReceipt, VerifiedDeployment } from "@vennor/sdk";
import type { ReadControls } from "./workspace-reads";
type Decision = {
  decisionId: string;
  vault: string;
  strategyId: string;
  action: string;
  authorizationStatus: string;
  recordedAt: string;
  reasons: string[];
};
type Indexed = NormalizedReceipt & { confirmationStatus: string };
type Activity = {
  receipts: { data: Indexed[]; cursor: { blockHash: Hash; blockNumber: string }; syncState: string };
  decisions: {
    data: { operator: Decision[] | null };
    cursor: { blockHash: Hash; blockNumber: string };
    syncState: string;
  };
};
export function ActivityPanel(
  { vault, deployment, client, reads }: { vault: Address; deployment: VerifiedDeployment; client: PublicClient; reads: ReadControls },
) {
  const [data, setData] = useState<Activity | null>(null),
    [error, setError] = useState(""),
    [load, setLoad] = useState(0), [loading, setLoading] = useState(true);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    (async () => {
      const r = await fetch("/api/activity", { cache: "no-store", signal: abort.signal });
      const v = await r.json();
      if (!r.ok) throw Error(v.error ?? "Activity could not be loaded.");
      for (const page of [v.receipts, v.decisions]) {
        if (
          !page.cursor || !page.cursor.blockHash ||
          (await client.getBlock({ blockNumber: BigInt(page.cursor.blockNumber) })).hash !==
            page.cursor.blockHash
        ) throw Error("Indexed history is stale. Refresh after the service catches up.");
      }
      if (
        !Array.isArray(v.receipts.data) ||
        !(v.decisions.data.operator === null || Array.isArray(v.decisions.data.operator))
      ) throw Error("Invalid activity response.");
      if (!abort.signal.aborted) { setData(v as Activity); setError(""); }
    })().catch((e) => {
      if (!abort.signal.aborted) setError(e.message);
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [load, reads.revision, deployment, client]);
  const { onRead } = reads;
  useEffect(() => {
    const detail = data ? "Receipts through block " + data.receipts.cursor.blockNumber + " · " + data.receipts.syncState +
      ". Decisions through block " + data.decisions.cursor.blockNumber + " · " + data.decisions.syncState + "." : "Reading…";
    onRead("index", { loading, failed: !!error, detail: error ? (data ? "Last verified: " + detail + " " : "") + error : detail });
  }, [data, error, loading, onRead]);
  const receipts = data?.receipts.data.filter((r) =>
    r.vaults.some((v) => v.toLowerCase() === vault.toLowerCase())
  );
  const decisions = data?.decisions.data.operator?.filter((d) =>
    d.vault.toLowerCase() === vault.toLowerCase()
  );
  return (
    <section className="journey-card">
      <div className="section-heading">
        <h2>Execution activity</h2>
      </div>
      {error && <p role="alert">{data && "Showing the last verified index. "}{error} <button onClick={() => setLoad(v => v + 1)} disabled={loading}>Retry execution index</button></p>}
      {!data ? !error && <p role="status">Loading indexed activity…</p> : (
        <>
          <h3>Vault receipts</h3>
          {!receipts?.length
            ? <p>No vault receipts in the latest page.</p>
            : receipts.map((r) => (
              <details key={r.transactionHash}>
                <summary>
                  {r.kind} · block {r.blockNumber} · {r.confirmationStatus} · {r.reconciliation.status}
                </summary>
                <code>{r.transactionHash}</code>
                {r.legs.map((l) => (
                  <dl key={l.vault}>
                    <dt>
                      {l.vault.toLowerCase() === deployment.vaults[0].vault.toLowerCase()
                        ? "Vault A"
                        : "Vault B"}
                    </dt>
                    <dd>
                      Token 0 · {formatUnits(BigInt(l.before0), deployment.decimals[0])} →{" "}
                      {formatUnits(BigInt(l.after0), deployment.decimals[0])}
                    </dd>
                    <dd>
                      Token 1 · {formatUnits(BigInt(l.before1), deployment.decimals[1])} →{" "}
                      {formatUnits(BigInt(l.after1), deployment.decimals[1])}
                    </dd>
                    <dd>
                      Charged cost · {formatUnits(BigInt(l.chargedCostQuote), deployment.decimals[1])} token 1
                    </dd>
                  </dl>
                ))}
                {r.reconciliation.missing.length > 0 && (
                  <p>Missing verification · {r.reconciliation.missing.join(", ")}</p>
                )}
                <details>
                  <summary>Transaction details</summary>
                  <pre>{JSON.stringify(r,null,2)}</pre>
                </details>
              </details>
            ))}
          <h3>Strategy decisions</h3>
          {!decisions
            ? <p>No operator decision feed is configured.</p>
            : !decisions.length
            ? <p>No decisions for this vault in the latest page.</p>
            : decisions.map((d) => (
              <div key={d.decisionId}>
                <strong>{d.strategyId} · {d.action}</strong>
                <p>{d.recordedAt} · {d.authorizationStatus} · {d.reasons.join(", ")}</p>
              </div>
            ))}
        </>
      )}
    </section>
  );
}
