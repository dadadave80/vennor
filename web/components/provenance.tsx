import { evidenceLabel, type Evidence } from "@/lib/evidence";
import { RefreshIcon } from "./primitives";

function timestamp(value?: string) {
  if (!value) return "Pending";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : `${date.toLocaleString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} UTC`;
}

export function Provenance({ evidence, error, loading, refresh }: { evidence: Evidence | null; error?: string; loading: boolean; refresh: () => void }) {
  const revision = evidence?.sourceRevision;
  return <aside className="provenance" aria-labelledby="provenance-title">
    <div className="rail-heading"><h2 id="provenance-title">Run provenance</h2><button className="icon-button" aria-label="Reload evidence" title="Reload evidence" onClick={refresh} disabled={loading}><RefreshIcon /></button></div>
    <dl className="metadata">
      <div><dt>Environment</dt><dd>{evidence ? evidenceLabel(evidence.evidenceLevel) : "Pending"}</dd></div>
      <div><dt>Source revision</dt><dd className="revision" title={revision}>{revision ? `${revision.slice(0, 12)}${evidence?.sourceDirty ? " + changes" : ""}` : "Pending"}</dd></div>
      {evidence?.sourceTreeDigest && <div><dt>Tree digest</dt><dd className="revision" title={evidence.sourceTreeDigest}>{evidence.sourceTreeDigest.slice(0, 16)}</dd></div>}
      <div><dt>Generated</dt><dd>{timestamp(evidence?.generatedAt)}</dd></div>
    </dl>
    <p className="provenance-note" role="status">{loading ? "Loading recorded evidence…" : error ?? (evidence ? "Recorded evidence. No wallet or live balance connection." : "No execution result loaded.")}</p>
    {evidence ? <a className="outline-button receipt-button" href="/evidence.json" download="mandate-evidence.json">Download receipt</a> : <button className="outline-button receipt-button" disabled>Download receipt</button>}
    {evidence?.summary && <dl className="run-summary">
      {evidence.summary.solidityTestsPassed !== undefined && <div><dt>Solidity tests passed</dt><dd>{evidence.summary.solidityTestsPassed}</dd></div>}
      {evidence.summary.pythonTestsPassed !== undefined && <div><dt>Python tests passed</dt><dd>{evidence.summary.pythonTestsPassed}</dd></div>}
      {evidence.summary.fuzzRuns !== undefined && <div><dt>Fuzz runs / test</dt><dd>{evidence.summary.fuzzRuns.toLocaleString("en-US")}</dd></div>}
    </dl>}
  </aside>;
}
