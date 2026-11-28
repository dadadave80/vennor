import { useState } from "react";
import { compareRuns, formatAmount, gasLabel, numberLabel, type Evidence, type Scenario } from "@/lib/evidence";
import { ArrowIcon, EmptyState } from "./primitives";

function RunSelect({ label, items, value, onChange }: { label: string; items: Scenario[]; value: string; onChange: (id: string) => void }) {
  return <label className="comparison-picker"><span>{label}</span><span className="select-wrap"><select value={value} onChange={(event) => onChange(event.target.value)} aria-label={label} disabled={!items.length}>{!items.length && <option value="">Awaiting evidence</option>}{items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select><ArrowIcon down /></span></label>;
}

export function ComparisonPanel({ evidence }: { evidence: Evidence | null }) {
  const enabled = evidence?.scenarios.filter((item) => item.crossingEnabled && item.success) ?? [];
  const disabled = evidence?.scenarios.filter((item) => !item.crossingEnabled && item.success) ?? [];
  const [leftId, setLeftId] = useState("");
  const [rightId, setRightId] = useState("");
  const left = enabled.find((item) => item.id === leftId) ?? enabled[0];
  const right = disabled.find((item) => item.id === rightId) ?? disabled.find((item) => item.comparisonGroup === left?.comparisonGroup) ?? disabled[0];
  const comparison = compareRuns(left, right);
  const rows = [
    { label: "External inventory", unit: "WETH equivalent", left: formatAmount(left?.externalBaseEquivalent0, 18), right: formatAmount(right?.externalBaseEquivalent0, 18) },
    { label: "WETH sold externally", unit: "WETH", left: formatAmount(left?.externalSold0, 18), right: formatAmount(right?.externalSold0, 18) },
    { label: "USDC sold externally", unit: "USDC", left: formatAmount(left?.externalSold1, 6), right: formatAmount(right?.externalSold1, 6) },
    { label: gasLabel(left, evidence), unit: "gas units", left: numberLabel(left?.gasUsed), right: numberLabel(right?.gasUsed) },
    { label: "Vault A · charged cost", unit: "USDC", left: formatAmount(left?.vaults[0]?.chargedCostQuote, 6), right: formatAmount(right?.vaults[0]?.chargedCostQuote, 6) },
    { label: "Vault B · charged cost", unit: "USDC", left: formatAmount(left?.vaults[1]?.chargedCostQuote, 6), right: formatAmount(right?.vaults[1]?.chargedCostQuote, 6) },
  ];
  return <section className="panel comparison-panel" aria-labelledby="comparison-title">
    <div className="panel-heading"><h2 id="comparison-title">Crossing, isolated</h2></div>
    <p className="section-description">Compare a crossed batch with the same batched execution without crossing. Keep the coordination benefit separate from batching.</p>
    <div className="comparison-selects"><RunSelect label="Crossing enabled" items={enabled} value={left?.id ?? ""} onChange={setLeftId} /><RunSelect label="Crossing disabled" items={disabled} value={right?.id ?? ""} onChange={setRightId} /></div>
    {!left || !right ? <EmptyState>Both recorded runs are needed to make this comparison.</EmptyState> : <>
      <p className={`comparison-basis ${comparison.comparable ? "confirmed" : "unconfirmed"}`}>{comparison.comparable ? "Same declared fixture · opening assets and target ranges match" : "Comparable inputs are not confirmed by this manifest."}</p>
      <div className="table-scroll"><table className="comparison-table"><thead><tr><th scope="col">Recorded result</th><th scope="col">Crossing enabled</th><th scope="col">Crossing disabled</th></tr></thead><tbody>{rows.map((row) => <tr key={row.label}><th scope="row">{row.label}<span className="unit-label">{row.unit}</span></th><td>{row.left}</td><td>{row.right}</td></tr>)}</tbody></table></div>
      {comparison.reduction && <div className="comparison-result"><strong>{comparison.reduction}</strong><p>less gross external inventory in this fixture.<br /><span>{formatAmount(comparison.avoided, 18)} WETH equivalent avoided. This is not yield or net savings.</span></p></div>}
      <p className="measurement-note">{gasLabel(left, evidence) === "EVM call gas" ? "Gas measures the clearinghouse call only; it excludes intrinsic transaction and calldata costs." : "Read the receipt's gas scope before interpreting this measurement."} Price and residual-spread assumptions are synthetic unless the manifest states otherwise.</p>
    </>}
  </section>;
}
