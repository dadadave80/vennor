import { useState } from "react";
import type { Gate } from "@/lib/evidence";
import { Status } from "./primitives";

export function GateMatrix({ gates, expanded = false }: { gates: Gate[]; expanded?: boolean }) {
  const [filter, setFilter] = useState<"all" | Gate["status"]>("all");
  const visible = gates.filter((gate) => filter === "all" || gate.status === filter);
  return <section className="checks" aria-labelledby="checks-title">
    <div className="section-heading"><h2 id="checks-title">Checks that matter</h2>{expanded && <div className="filters" aria-label="Filter checks">{(["all", "pass", "pending", "fail"] as const).map((value) => <button key={value} onClick={() => setFilter(value)} aria-pressed={filter === value} className={filter === value ? "selected" : ""}>{value === "all" ? "All" : value === "pass" ? "Passed" : value === "fail" ? "Failed" : "Pending"}</button>)}</div>}</div>
    {expanded && <p className="section-description">Each result belongs to the recorded source revision. A passing check is implementation evidence, not an independent audit.</p>}
    <div className="gate-list">
      {visible.map((gate) => <details className="gate-row" key={gate.id}>
        <summary><span className="gate-name">{expanded && <span className="gate-id">{gate.id}</span>}{gate.label}</span><Status status={gate.status} /></summary>
        <div className="gate-detail"><p>{gate.detail ?? "See the source test and recorded run for this check's exact scope."}</p>{gate.test && <p className="source-test">Source test <code>{gate.test}</code></p>}</div>
      </details>)}
      {!visible.length && <p className="no-results">No checks with this status in the loaded record.</p>}
    </div>
  </section>;
}
