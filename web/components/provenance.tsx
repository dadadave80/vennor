import { evidenceLabel, type Evidence } from "@/lib/evidence";
import { RefreshIcon } from "./primitives";

function timestamp(value?: string) {
  if (!value) return "Pending";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : `${date.toLocaleString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} UTC`;
}

export function Provenance({ evidence, error, loading, refresh,download }: { download?:string; evidence: Evidence | null; error?: string; loading: boolean; refresh: () => void }) {
  const revision = evidence?.sourceRevision;
  return <aside className="provenance" aria-labelledby="provenance-title">
    <div className="rail-heading"><h2 id="provenance-title">Run provenance</h2><button className="icon-button" aria-label="Reload evidence" title="Reload evidence" onClick={refresh} disabled={loading}><RefreshIcon /></button></div>
    <dl className="metadata">
      {evidence && <div><dt>Recording</dt><dd>{evidence.schemaVersion===1?"Historical schema 1":evidence.runId}</dd></div>}
      {evidence?.manifestSha256 && <div><dt>Manifest SHA-256</dt><dd className="revision" title={evidence.manifestSha256}>{evidence.manifestSha256.slice(0,16)}</dd></div>}
      <div><dt>Environment</dt><dd>{evidence ? evidenceLabel(evidence.evidenceLevel) : "Pending"}</dd></div>
      <div><dt>Source revision</dt><dd className="revision" title={revision}>{revision ? `${revision.slice(0, 12)}${evidence?.sourceDirty ? " + changes" : ""}` : "Pending"}</dd></div>
      {evidence?.sourceTreeDigest && <div><dt>Tree digest</dt><dd className="revision" title={evidence.sourceTreeDigest}>{evidence.sourceTreeDigest.slice(0, 16)}</dd></div>}
      <div><dt>Generated</dt><dd>{timestamp(evidence?.generatedAt)}</dd></div>
      {evidence&&<><div><dt>Asset order</dt><dd>WETH (18) / USDC (6)</dd></div><div><dt>Reference</dt><dd>Token1 atoms per token0 atom × 10¹⁸</dd></div></>}
    </dl>
    <p className="provenance-note" role="status">{loading ? (evidence ? "Loading recorded results… Showing the previous recording." : "Loading recorded results…") : error ? (evidence ? "Couldn’t load these results. Try again. Showing the previous recording." : "Couldn’t load these results. Try again.") : evidence ? "Recorded execution from a local fixture." : "Results pending."}</p>
    {error&&<details><summary>Request details</summary><p>{error}</p></details>}
    {error&&<button className="outline-button" onClick={refresh}>Try again</button>}
    {evidence ? <a className="outline-button receipt-button" href={download} download="vennor-evidence.json">Download benchmark</a> : <button className="outline-button receipt-button" disabled>Download benchmark</button>}
    {evidence?.summary && <dl className="run-summary">
      {evidence.summary.solidityTestsPassed !== undefined && <div><dt>Solidity tests passed</dt><dd>{evidence.summary.solidityTestsPassed}</dd></div>}
      {evidence.summary.pythonTestsPassed !== undefined && <div><dt>Python tests passed</dt><dd>{evidence.summary.pythonTestsPassed}</dd></div>}
      {evidence.summary.fuzzRuns !== undefined && <div><dt>Fuzz runs / test</dt><dd>{evidence.summary.fuzzRuns.toLocaleString("en-US")}</dd></div>}
    </dl>}
  </aside>;
}
