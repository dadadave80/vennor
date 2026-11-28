"use client";

import { sha256 } from "viem";
import { useCallback, useEffect, useState } from "react";
import { evidenceLabel, parseEvidence, pendingGates, type Evidence } from "@/lib/evidence";
import { TransitionPanel } from "./transition-panel";
import { ComparisonPanel } from "./comparison-panel";
import { Provenance } from "./provenance";
import { RecordedReceipts } from "./recorded-receipts";
import { GateMatrix } from "./gate-matrix";

const tabs = ["Transition", "Comparison", "Guarantees"] as const;
type Tab = (typeof tabs)[number];

export function EvidenceConsole() {
  const [tab, setTab] = useState<Tab>("Transition");
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [download,setDownload]=useState<string>();
  useEffect(()=>()=>{if(download)URL.revokeObjectURL(download);},[download]);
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
        const bytes=await response.arrayBuffer();
        const hash = sha256(new Uint8Array(bytes)).slice(2);
        return {evidence:parseEvidence(JSON.parse(new TextDecoder().decode(bytes)), hash),bytes};
      })
      .then((result) => {
        if(controller.signal.aborted)return;
        setEvidence(result?.evidence??null);
        setDownload(result?URL.createObjectURL(new Blob([result.bytes],{type:"application/json"})):undefined);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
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
      <a href="/workspace" className="workspace-link">Vault workspace <span aria-hidden="true">↗</span></a>
      <span className={`environment-label ${evidence ? "loaded" : ""}`}><span aria-hidden="true" />{evidenceLabel(evidence?.evidenceLevel)}</span>
    </div></header>
    <main id="main" className="main-shell">
      <section className="intro"><h1>Recorded execution</h1><p>Inspect historical vault transitions, compare executions and download their evidence.</p><div className="scope-row"><span>2 independent vaults</span><span>1 static-fee pool</span><span>WETH / USDC fixture</span><span>Local evidence</span></div></section>
      <div className="evidence-layout"><div className="primary-surface">
        {tab === "Transition" && <TransitionPanel scenarios={evidence?.scenarios ?? []} selectedId={scenario?.id ?? ""} onSelect={setSelectedId} scenario={scenario} evidenceLevel={evidence?.evidenceLevel} />}
        {tab === "Transition" && <RecordedReceipts />}
        {tab === "Comparison" && <ComparisonPanel evidence={evidence} />}
        {tab === "Guarantees" && <GateMatrix gates={gates} expanded />}
      </div><Provenance download={download} evidence={evidence} error={error} loading={loading} refresh={refresh} /></div>
      {tab !== "Guarantees" && <GateMatrix gates={previewGates.length ? previewGates : gates.slice(0, 3)} />}
      {evidence?.limitations.length ? <section className="limitations" aria-label="Evidence limitations"><h2>Measurement limits</h2><ul>{evidence.limitations.map((limitation, index) => <li key={index}>{limitation}</li>)}</ul></section> : null}
      <footer className="page-footer">Quantities use the fixture assets’ recorded decimals.</footer>
    </main>
  </>;
}
