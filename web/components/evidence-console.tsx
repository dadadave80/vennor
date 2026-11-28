"use client";

import { useCallback, useEffect, useState } from "react";
import { evidenceLabel, parseEvidence, pendingGates, type Evidence } from "@/lib/evidence";
import { TransitionPanel } from "./transition-panel";
import { ComparisonPanel } from "./comparison-panel";
import { Provenance } from "./provenance";
import { GateMatrix } from "./gate-matrix";

const tabs = ["Transition", "Comparison", "Guarantees"] as const;
type Tab = (typeof tabs)[number];

export function EvidenceConsole() {
  const [tab, setTab] = useState<Tab>("Transition");
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState("");
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    fetch("/evidence.json", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Evidence request returned ${response.status}.`);
        return parseEvidence(await response.json());
      })
      .then((result) => { if (!controller.signal.aborted) setEvidence(result); })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setEvidence(null);
          setError(cause instanceof Error ? `Evidence unavailable: ${cause.message}` : "Evidence could not be loaded.");
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload]);

  const scenario = evidence?.scenarios.find((item) => item.id === selectedId) ?? evidence?.scenarios.find((item) => item.crossingEnabled && item.success) ?? evidence?.scenarios[0];
  const gates = evidence?.gates.length ? evidence.gates : pendingGates;
  const previewGates = gates.filter((gate) => ["V2", "R1", "E1"].includes(gate.id));

  return <>
    <a className="skip-link" href="#main">Skip to evidence</a>
    <header className="app-header"><div className="header-inner">
      <a href="/" className="wordmark" aria-label="Vennor home">Vennor</a>
      <nav aria-label="Evidence views">{tabs.map((item) => <button key={item} className={tab === item ? "nav-tab selected" : "nav-tab"} aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}</nav>
      <span className={`environment-label ${evidence ? "loaded" : ""}`}><span aria-hidden="true" />{evidenceLabel(evidence?.evidenceLevel)}</span>
    </div></header>
    <main id="main" className="main-shell">
      <section className="intro"><h1>Independent strategies. Coordinated liquidity.</h1><p>Inspect how two vaults coordinate liquidity while keeping their own limits and exit rights.</p><div className="scope-row"><span>2 independent vaults</span><span>1 static-fee pool</span><span>WETH / USDC fixture</span><span>Local evidence</span></div></section>
      <div className="evidence-layout"><div className="primary-surface">
        {tab === "Transition" && <TransitionPanel scenarios={evidence?.scenarios ?? []} selectedId={scenario?.id ?? ""} onSelect={setSelectedId} scenario={scenario} evidenceLevel={evidence?.evidenceLevel} />}
        {tab === "Comparison" && <ComparisonPanel evidence={evidence} />}
        {tab === "Guarantees" && <GateMatrix gates={gates} expanded />}
      </div><Provenance evidence={evidence} error={error} loading={loading} refresh={refresh} /></div>
      {tab !== "Guarantees" && <GateMatrix gates={previewGates.length ? previewGates : gates.slice(0, 3)} />}
      {evidence?.limitations.length ? <section className="limitations" aria-label="Evidence limitations"><h2>What this run does not establish</h2><ul>{evidence.limitations.map((limitation, index) => <li key={index}>{limitation}</li>)}</ul></section> : null}
      <footer className="page-footer">Gross matching is not yield. Model assumptions and execution evidence are labeled separately.</footer>
    </main>
  </>;
}
