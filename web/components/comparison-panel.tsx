import { useState } from "react";
import {
  compareRuns,
  type Evidence,
  formatAmount,
  gasLabel,
  numberLabel,
  type Scenario,
} from "@/lib/evidence";
import { ArrowIcon, EmptyState } from "./primitives";

function RunSelect(
  { label, items, value, onChange }: {
    label: string;
    items: Scenario[];
    value: string;
    onChange: (id: string) => void;
  },
) {
  return (
    <label className="comparison-picker">
      <span>{label}</span>
      <span className="select-wrap">
        <select
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-label={label}
          disabled={!items.length}
        >
          {!items.length && <option value="">Awaiting evidence</option>}
          {items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <ArrowIcon down />
      </span>
    </label>
  );
}

export function ComparisonPanel({ evidence }: { evidence: Evidence | null }) {
  const enabled = evidence?.scenarios.filter((item) => item.crossingEnabled) ?? [];
  const disabled = evidence?.scenarios.filter((item) => !item.crossingEnabled && item.executionMode!=="single") ?? [];
  const [leftId, setLeftId] = useState("");
  const [rightId, setRightId] = useState("");
  const left = enabled.find((item) => item.id === leftId) ?? enabled[0];
  const right = disabled.find((item) => item.id === rightId) ??
    disabled.find((item) => item.comparisonGroup === left?.comparisonGroup) ?? disabled[0];
  const comparison = compareRuns(left, right);
  const rows = [
    {
      label: "External inventory",
      unit: "WETH equivalent",
      left: formatAmount(left?.externalBaseEquivalent0, 18),
      right: formatAmount(right?.externalBaseEquivalent0, 18),
    },
    {
      label: "WETH sold externally",
      unit: "WETH",
      left: formatAmount(left?.externalSold0, 18),
      right: formatAmount(right?.externalSold0, 18),
    },
    {
      label: "USDC sold externally",
      unit: "USDC",
      left: formatAmount(left?.externalSold1, 6),
      right: formatAmount(right?.externalSold1, 6),
    },
    {
      label: gasLabel(left, evidence),
      unit: "gas units",
      left: numberLabel(left?.gasUsed),
      right: numberLabel(right?.gasUsed),
    },
    {
      label: "Vault A · charged cost",
      unit: "USDC",
      left: formatAmount(left?.vaults[0]?.chargedCostQuote, 6),
      right: formatAmount(right?.vaults[0]?.chargedCostQuote, 6),
    },
    {
      label: "Vault B · charged cost",
      unit: "USDC",
      left: formatAmount(left?.vaults[1]?.chargedCostQuote, 6),
      right: formatAmount(right?.vaults[1]?.chargedCostQuote, 6),
    },
  ];
  const [method, setMethod] = useState<"controlled" | "independent">("controlled");
  return (
    <section className="panel comparison-panel" aria-labelledby="comparison-title">
      <div className="panel-heading">
        <h2 id="comparison-title">Execution comparison</h2>
      </div>
      <div className="filters" aria-label="Comparison method">
        <button
          aria-pressed={method === "controlled"}
          className={method === "controlled" ? "selected" : ""}
          onClick={() => setMethod("controlled")}
        >
          Controlled crossing
        </button>
        <button
          aria-pressed={method === "independent"}
          className={method === "independent" ? "selected" : ""}
          onClick={() => setMethod("independent")}
        >
          Independent execution
        </button>
      </div>
      {method === "independent"
        ? (
          <>
            <p className="section-description">
              Compare each vault with the independent route available when its strategy was ready.
            </p>
            {evidence?.independent.length
              ? evidence.independent.map((r, i) => (
                <section className="scenario-detail" key={r.requestId + r.baseline + i}>
                  <h3>{r.requestId}</h3>
                  <p>{r.baseline} · {r.leg?.evaluationAt ?? "Valuation time unavailable"}</p>
                  {r.leg && (
                    <p>
                      Ending assets (token0 / token1 atoms) · Vennor{" "}
                      {numberLabel(r.leg.assetsAfterVennor.token0)} /{" "}
                      {numberLabel(r.leg.assetsAfterVennor.token1)} · alternative{" "}
                      {numberLabel(r.leg.assetsAfterAlternative.token0)} /{" "}
                      {numberLabel(r.leg.assetsAfterAlternative.token1)}.
                    </p>
                  )}
                  <p>
                    Net gain (token1 atoms){" "}
                    <strong>
                      {r.netGainQuote
                        ? (r.netGainQuote.denominator === "1"
                          ? r.netGainQuote.numerator
                          : r.netGainQuote.numerator + " / " + r.netGainQuote.denominator)
                        : "—"}
                    </strong>
                  </p>
                  {r.missing.length > 0 && (
                    <>
                      <p>Incomplete comparison</p>
                      <ul>{r.missing.map((s) => <li key={s}>{s}</li>)}</ul>
                    </>
                  )}
                  {r.leg && (
                    <details>
                      <summary>Costs, timing and operator limits</summary>
                      <p>
                        Wait {r.leg.elapsedWaitMs} ms ·{" "}
                        {r.leg.operatorLimitsPassed ? "Within limits" : "Outside operator limits"} ·{" "}
                        {r.leg.gasAllocationRule}
                      </p>
                      {([["Selected", r.leg.vennorCosts], ["Alternative", r.leg.alternativeCosts]] as const)
                        .map(([name, lines]) => (
                          <div key={String(name)}>
                            <strong>{String(name)}</strong>
                            <ul>
                              {lines.map((c, j) => (
                                <li key={j}>
                                  {c.kind} · {c.payer} · {c.amountQuote.numerator}/{c.amountQuote.denominator}
                                  {" "}
                                  token1 atoms · {c.representation} · {c.basis}
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                    </details>
                  )}
                </section>
              ))
              : (
                <>
                  <EmptyState>Incomplete comparison · net gain —</EmptyState>
                  <p className="measurement-note">
                    The local receipt set includes standalone execution. A common pre-decision state,
                    contemporary independent alternatives, ordered liquidity and fee histories, and complete
                    per-vault costs are still needed for a gain estimate.
                  </p>
                  <a className="outline-button receipt-button" href="/recordings/index-rehearsal" download>
                    Download recorded transactions
                  </a>
                </>
              )}
          </>
        )
        : (
          <>
            <p className="section-description">
              Compare a crossed batch with the same batched execution without crossing. Keep the coordination
              benefit separate from batching.
            </p>
            <div className="comparison-selects">
              <RunSelect
                label="Crossing enabled"
                items={enabled}
                value={left?.id ?? ""}
                onChange={setLeftId}
              />
              <RunSelect
                label="Crossing disabled"
                items={disabled}
                value={right?.id ?? ""}
                onChange={setRightId}
              />
            </div>
            {(!left || !right) && <EmptyState>Both recorded runs are needed.</EmptyState>}
            {(left || right) && (
              <>
                <p className={`comparison-basis ${comparison.comparable ? "confirmed" : "unconfirmed"}`}>
                  {comparison.comparable
                    ? "Shared opening state and equivalent signed objectives"
                    : "These runs aren’t comparable under this method."}
                </p>
                {!comparison.comparable && (
                  <ul>{comparison.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
                )}
                <div className="table-scroll" role="region" aria-label="Execution comparison table" tabIndex={0}>
                  <table className="comparison-table">
                    <thead>
                      <tr>
                        <th scope="col">Recorded result</th>
                        <th scope="col">Crossing enabled</th>
                        <th scope="col">Crossing disabled</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.label}>
                          <th scope="row">
                            {row.label}
                            <span className="unit-label">{row.unit}</span>
                          </th>
                          <td>{row.left}</td>
                          <td>{row.right}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {(comparison.reduction || comparison.increase) && (
                  <div className="comparison-result">
                    <strong>{comparison.reduction ?? comparison.increase}</strong>
                    <p>
                      {comparison.excess
                        ? "more gross external inventory"
                        : comparison.avoided === "0"
                        ? "change in gross external inventory"
                        : "less gross external inventory"} in this fixture.<br />
                      <span>
                        {formatAmount(comparison.avoided ?? comparison.excess, 18)} WETH equivalent{" "}
                        {comparison.excess ? "added" : "avoided"}.
                      </span>
                    </p>
                  </div>
                )}
                {comparison.gasDelta !== undefined && (
                  <p className="measurement-note">
                    Crossing changes the measured call by {BigInt(comparison.gasDelta) > 0n ? "+" : ""}
                    {BigInt(comparison.gasDelta).toLocaleString("en-US")} gas units.
                  </p>
                )}
                <p className="measurement-note">
                  All-in net gain —. Network cost in token1, allocation to each payer and delay effects are
                  unavailable.
                </p>
                <p className="measurement-note">
                  {gasLabel(left, evidence) === "EVM call gas"
                    ? "Call gas excludes intrinsic transaction and calldata costs."
                    : "Read the receipt's gas scope before interpreting this measurement."}{" "}
                  Price and residual-spread assumptions are synthetic unless the manifest states otherwise.
                </p>
              </>
            )}
          </>
        )}
    </section>
  );
}
