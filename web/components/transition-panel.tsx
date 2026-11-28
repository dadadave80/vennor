import { useState } from "react";
import { formatAmount, numberLabel, tickRange, type Scenario, type VaultEvidence } from "@/lib/evidence";
import { ArrowIcon } from "./primitives";

const stages = [
  { id: "remove", label: "Remove ranges", detail: "Each vault removes its own native position inside the atomic transaction." },
  { id: "cross", label: "Cross + residual", detail: "The solver supplies unmatched inventory." },
  { id: "restore", label: "Restore ranges", detail: "Each vault's replacement range must satisfy its own signed limits." },
] as const;

function AssetValue({ amount, decimals }: { amount?: string; decimals: number }) {
  return <span className="numeric" title={amount === undefined ? "No evidence loaded" : `${amount} atomic units`}>{formatAmount(amount, decimals)}</span>;
}

function VaultColumn({ vault, index, stage }: { vault?: VaultEvidence; index: number; stage: string }) {
  return <section className={`vault-column vault-${index}`} aria-label={vault?.name ?? `Vault ${index === 0 ? "A" : "B"}`}>
    <h3>{vault?.name ?? `Vault ${index === 0 ? "A" : "B"}`}</h3>
    <table className="vault-table">
      <thead><tr><th scope="col"><span className="sr-only">Asset or position</span></th><th scope="col" className={stage === "remove" ? "focused-column" : ""}>Before</th><th scope="col" className={stage === "restore" ? "focused-column" : ""}>After</th></tr></thead>
      <tbody>
        <tr><th scope="row">WETH</th><td><AssetValue amount={vault?.before0} decimals={18} /></td><td><AssetValue amount={vault?.after0} decimals={18} /></td></tr>
        <tr><th scope="row">USDC</th><td><AssetValue amount={vault?.before1} decimals={6} /></td><td><AssetValue amount={vault?.after1} decimals={6} /></td></tr>
        <tr><th scope="row">LP range <span className="unit-label">ticks</span></th><td className="range-value">{tickRange(vault?.beforeLower, vault?.beforeUpper)}</td><td className="range-value">{tickRange(vault?.lower, vault?.upper)}</td></tr>
      </tbody>
    </table>
    {vault && <dl className="vault-details">
      <div><dt>Cost charged</dt><dd>{formatAmount(vault.chargedCostQuote, 6)} <span>USDC</span></dd></div>
      <div><dt>Rebalance budget left</dt><dd>{formatAmount(vault.remainingBudgetQuote, 6)} <span>USDC</span></dd></div>
      <div><dt>Position epoch</dt><dd>{numberLabel(vault.positionEpoch)}</dd></div>
    </dl>}
  </section>;
}

export function TransitionPanel({ scenarios, selectedId, onSelect, scenario, evidenceLevel }: { scenarios: Scenario[]; selectedId: string; onSelect: (id: string) => void; scenario?: Scenario; evidenceLevel?: string }) {
  const [stage, setStage] = useState<(typeof stages)[number]["id"]>("cross");
  return <section className="panel transition-panel" aria-labelledby="transition-title">
    <div className="panel-heading">
      <h2 id="transition-title">The transition</h2>
      <label className="scenario-picker"><span>Scenario</span><span className="select-wrap"><select aria-label="Scenario" value={selectedId} onChange={(event) => onSelect(event.target.value)} disabled={!scenarios.length}>
        {!scenarios.length && <option value="">Results pending</option>}
        {scenarios.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select><ArrowIcon down /></span></label>
    </div>
    {scenario && <div className={`scenario-note ${!scenario.success ? "rejected" : ""}`}><span>{evidenceLevel?.includes("model") ? "Model output" : scenario.success ? "Recorded execution" : "Recorded rejection"} · total vault entitlement</span><span>{scenario.executionMode==="single"?"Standalone execution":scenario.crossingEnabled?"Crossing enabled":"Crossing disabled"}</span></div>}
    <div className="vault-pair"><VaultColumn vault={scenario?.vaults[0]} index={0} stage={stage} />{scenario?.executionMode!=="single"&&<VaultColumn vault={scenario?.vaults[1]} index={1} stage={stage} />}</div>
    {scenario && <div className="settlement-summary">
      <div><span>Internally crossed</span><strong>{formatAmount(scenario.matched0, 18)} <small>WETH</small></strong></div>
      <div><span>External inventory</span><strong>{formatAmount(scenario.externalBaseEquivalent0, 18)} <small>WETH equivalent</small></strong></div>
    </div>}
    {scenario?.fills&&<details className="scenario-detail"><summary>Measured execution amounts</summary>{scenario.fills.map((fill,i)=><div key={i}><strong>{scenario.vaults[i].name}</strong><p>Sold {fill.sold} {fill.sellToken0?"WETH":"USDC"} atoms · matched {fill.matchedSell} in / {fill.matchedBuy} {fill.sellToken0?"USDC":"WETH"} atoms out · residual {fill.residualSell} in / {fill.residualBuy} out · explicit fee {fill.explicitFeeQuote} USDC atoms.</p></div>)}</details>}
    <div className="transition-steps" aria-label="Transition stages">{stages.map((item) => <button key={item.id} className={stage === item.id ? "stage active" : "stage"} onClick={() => setStage(item.id)} aria-pressed={stage === item.id}>{scenario?.executionMode==="single"&&item.id==="cross"?"Standalone fill":item.label}</button>)}</div>
    <p className="stage-caption" aria-live="polite">{stages.find((item) => item.id === stage)?.detail}</p>
    {scenario?.detail && <p className="scenario-detail">{scenario.detail}</p>}
    {scenario?.comparisonGroup && <p className="source-test">Comparison group <code>{scenario.comparisonGroup}</code></p>}
    {scenario?.test && <p className="source-test">Source test <code>{scenario.test}</code></p>}
  </section>;
}
