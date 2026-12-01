import { useState } from "react";
import { ArrowIcon } from "./primitives";
import rehearsal from "../../evidence/index-rehearsal.json";
import { formatAmount, tickRange } from "@/lib/evidence";

const entries = [
  ["pair", "Paired execution"],
  ["fallback", "Standalone fallback"],
  ["single", "Standalone execution"],
  ["exit", "In-kind withdrawal"],
  ["cancellation", "Nonce cancellation"],
] as const;
type Entry = (typeof entries)[number][0];
export function RecordedReceipts() {
  const [selected, setSelected] = useState<Entry>("fallback");
  const receipt = rehearsal[selected];
  return (
    <section className="panel" style={{ marginTop: 18 }} aria-labelledby="receipts-heading">
      <div className="panel-heading">
        <h2 id="receipts-heading">Recorded transaction receipts</h2>
        <label className="scenario-picker">
          Transaction{" "}
          <span className="select-wrap">
            <select
              aria-label="Recorded transaction"
              value={selected}
              onChange={(e) => setSelected(e.target.value as Entry)}
            >
              {entries.map(([key, title]) => <option value={key} key={key}>{title}</option>)}
            </select>
            <ArrowIcon down />
          </span>
        </label>
      </div>
      <p className="section-description">
        Separate recorded indexer rehearsal · local Anvil · chain {receipt.chainId} · block {receipt.blockNumber} · transaction{" "}
        {receipt.transactionIndex}. {receipt.reconciliation.status === "reconciled"
          ? "Reconciled from transaction evidence."
          : "Partial reconciliation."}
      </p>
      {receipt.legs.length > 0 && (
        <div className="table-scroll" role="region" aria-label="Recorded vault balances and costs" tabIndex={0}>
          <table className="comparison-table">
            <thead>
              <tr>
                <th>Vault</th>
                <th>WETH before / after</th>
                <th>USDC before / after</th>
                <th>Cost (USDC)</th>
                <th>Range (ticks)</th>
              </tr>
            </thead>
            <tbody>
              {receipt.legs.map((l) => (
                <tr key={l.vault}>
                  <th scope="row">
                    <abbr title={l.vault}>{l.vault.slice(0, 8)}…</abbr>
                  </th>
                  <td>{formatAmount(l.before0, 18)} / {formatAmount(l.after0, 18)}</td>
                  <td>{formatAmount(l.before1, 6)} / {formatAmount(l.after1, 6)}</td>
                  <td>{formatAmount(l.chargedCostQuote, 6)}</td>
                  <td>{tickRange(l.lower ?? undefined, l.upper ?? undefined)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {receipt.kind === "lifecycle" && (
        <p className="measurement-note">
          This withdrawal followed management in the same block. Its event records the payout. The
          post-withdrawal holdings and remaining range are unavailable.
        </p>
      )}
      <details className="scenario-detail" style={{ overflowWrap: "anywhere" }}>
        <summary>Receipt provenance and events</summary>
        <dl className="metadata">
          <div>
            <dt>Transaction</dt>
            <dd style={{ overflowWrap: "anywhere" }}>{receipt.transactionHash}</dd>
          </div>
          <div>
            <dt>Source revision</dt>
            <dd>{rehearsal.sourceRevision}</dd>
          </div>
          <div>
            <dt>Source tree SHA-256</dt>
            <dd style={{ overflowWrap: "anywhere" }}>{rehearsal.sourceTreeSha256}</dd>
          </div>
          <div>
            <dt>Generation time</dt>
            <dd>Unrecorded</dd>
          </div>
          <div>
            <dt>Events in log order</dt>
            <dd>{receipt.events.map((e) => e.name).join(", ")}</dd>
          </div>
          {receipt.reconciliation.missing.length > 0 && (
            <div>
              <dt>Missing verification</dt>
              <dd>{receipt.reconciliation.missing.join(", ")}</dd>
            </div>
          )}
        </dl>
      </details>
      <a className="outline-button receipt-button" href="/recordings/index-rehearsal" download>
        Download transaction receipts
      </a>
    </section>
  );
}
