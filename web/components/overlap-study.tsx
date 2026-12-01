"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { findOverlap, readTape, tapeFileBytes, type VaultTape } from "@/lib/overlap";
import tapeA from "../public/request-tape-a.json";
import tapeB from "../public/request-tape-b.json";
import styles from "./overlap-study.module.css";

type Slot = { tape?: VaultTape; error?: string; reading?: boolean };
const demo: [Slot, Slot] = [{ tape: readTape(tapeA) }, { tape: readTape(tapeB) }];

function windowText(from: string, until: string) {
  const start = from.replace("T", " ").replace(/(?:\.000)?Z$/, "");
  const end = (from.slice(0, 10) === until.slice(0, 10) ? until.slice(11) : until.replace("T", " ")).replace(/(?:\.000)?Z$/, "");
  return start + " – " + end + " UTC";
}

export function OverlapStudy() {
  const panel = useRef<HTMLDetailsElement>(null);
  const versions = useRef([0, 0]);
  const [imports, setImports] = useState<[Slot, Slot] | null>(null);
  const slots = imports ?? demo;
  const { report, problem } = useMemo(() => {
    if (!slots[0].tape || !slots[1].tape) return {};
    try { return { report: findOverlap(slots[0].tape, slots[1].tape) }; }
    catch (e) { return { problem: e instanceof Error ? e.message : "These tapes could not be compared." }; }
  }, [slots]);
  const excluded = report?.vaults.reduce((sum, v) => sum + v.total - v.readyBeforeCutoff, 0) ?? 0;

  useEffect(() => {
    const expand = () => {
      if (window.location.hash !== "#overlap" || !panel.current) return;
      panel.current.open = true;
      panel.current.scrollIntoView({ block: "start", behavior: "instant" });
    };
    expand();
    window.addEventListener("hashchange", expand);
    return () => window.removeEventListener("hashchange", expand);
  }, []);

  const update = (index: number, slot: Slot) => setImports(previous => {
    const next: [Slot, Slot] = previous ? [...previous] : [{}, {}];
    next[index] = slot;
    return next;
  });

  async function load(index: number, file: File) {
    const version = ++versions.current[index];
    const openedAtUtc = new Date().toISOString();
    update(index, { reading: true });
    try {
      if (file.size > tapeFileBytes) throw Error("Choose a JSON file of 64 KiB or less.");
      const tape = readTape(JSON.parse(await file.text()), openedAtUtc);
      if (versions.current[index] === version) update(index, { tape });
    } catch (e) {
      if (versions.current[index] === version) update(index, { error: e instanceof SyntaxError
        ? "This file is not valid JSON." : e instanceof Error ? e.message : "Could not open this file." });
    }
  }

  function restore() {
    versions.current[0]++;
    versions.current[1]++;
    setImports(null);
  }

  function download() {
    if (!report) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "vennor-overlap-result.json";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <details id="overlap" ref={panel} className={styles.panel}>
    <summary><h2>Find historical overlap</h2></summary>
    <p className={styles.intro}>Did two vaults want opposite trades at the same time? Compare anonymized WETH / USDC requests, including the price each side could accept.</p>
    <div className={styles.inputs}>
      {slots.map((slot, i) => <div className={styles.slot} key={i}>
        <span className={styles.label}>Vault {i === 0 ? "A" : "B"} request tape</span>
        <strong>{slot.tape?.vault ?? "Choose a vault file"}</strong>
        <p role="status">{slot.reading ? "Reading file…" : slot.error ? slot.error : slot.tape ?
          `${imports ? "Imported" : "Built-in"} · ${slot.tape.origin === "synthetic" ? "Synthetic" : "Operator-labeled"} · ${slot.tape.requests.length} requests` : "Waiting for a file"}</p>
        <div className={styles.actions}>
          <label className={styles.file}>Choose file<input type="file" aria-label={`Open vault ${i === 0 ? "A" : "B"} tape`}
            accept=".json,application/json" onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void load(i, file);
            }} /></label>
          <a href={i === 0 ? "/request-tape-a.json" : "/request-tape-b.json"} download>Download template {i === 0 ? "A" : "B"}</a>
        </div>
      </div>)}
    </div>
    <details className={styles.format}>
      <summary>Prepare your files</summary>
      <p>Use the same chain ID and 32-byte v4 pool ID, with distinct vault aliases and unique request IDs within each file. Each file accepts up to 64 requests and 64 KiB. Set <code>origin</code> to <code>operator</code> for your historical records.</p>
      <p>Sizes are WETH. The limit is the minimum USDC per WETH for a seller or the maximum for a buyer. Use decimal strings with up to 18 places for size and six for price.</p>
      <p>Record when the request became actionable and when it first expired, filled, changed, or was canceled. Times are UTC. An optional <code>maxWaitSeconds</code> shortens the window. Only positive-duration overlaps count. A zero-second wait or windows that touch only at expiry yield no candidate.</p>
      <p>Set <code>observedThroughUtc</code> to the end of your observation period. Both tapes use the earliest declared cutoff or file-open time. Requests starting at or after that instant are excluded. Earlier windows end at the cutoff if they were still open.</p>
    </details>
    {problem && <p className={styles.problem} role="alert">{problem}</p>}
    {report && <section aria-label="Historical overlap result" className={styles.result}>
      <header className={styles.heading}>
        <h3>{report.candidates.length} candidate {report.candidates.length === 1 ? "pair" : "pairs"}</h3>
        <p>{report.vaults.map(v => `${v.vault}: ${v.withCandidate} of ${v.readyBeforeCutoff} requests`).join(" · ")}</p>
      </header>
      <p>{report.provenance === "mixed" ? "Illustrative mix of synthetic and operator-labeled data" : report.provenance === "synthetic" ? "Synthetic observation" : "Operator-labeled history"} through <time dateTime={report.asOfUtc}>{report.asOfUtc.replace("T", " ").replace(/(?:\.000)?Z$/, " UTC")}</time>.</p>
      {excluded > 0 && <p>Requests starting at or after the cutoff are excluded ({excluded}).</p>}
      {report.candidates.length ? <>
        <p>Each row is a possible match. Pairs can share requests. Sizes show the smaller request before fees, gas, and token rounding.</p>
        <ol className={styles.pairs}>{report.candidates.slice(0, 8).map(c =>
          <li key={c.sellerVault + "/" + c.sellerRequest + "/" + c.buyerVault + "/" + c.buyerRequest}>
            <div><span>Seller → buyer</span><strong>{c.sellerVault} {c.sellerRequest} → {c.buyerVault} {c.buyerRequest}</strong></div>
            <div><span>Size overlap</span><strong>{c.maxSizeWeth} WETH</strong></div>
            <div><span>Common price · USDC/WETH</span><strong>{c.minUsdcPerWeth === c.maxUsdcPerWeth ? c.minUsdcPerWeth : c.minUsdcPerWeth + " – " + c.maxUsdcPerWeth}</strong></div>
            <div><span>Available window</span><strong>{windowText(c.fromUtc, c.untilUtc)}</strong></div>
          </li>)}</ol>
        {report.candidates.length > 8 && <p>Showing 8 of {report.candidates.length.toLocaleString("en-US")} pairs. The download includes every row.</p>}
      </> : <p>{report.vaults.some(v => v.total === 0) ? "At least one tape has no requests." : "No opposite requests shared a price and an open time window before the cutoff."}</p>}
      <p>Execution and net gains require firm outside quotes and a separate review.</p>
    </section>}
    <div className={styles.bottom}>
      <p>Files are read only in this browser tab. Refreshing clears them.</p>
      <div className={styles.actions}>
        {imports && <button type="button" onClick={restore}>Restore synthetic example</button>}
        {report && <button type="button" onClick={download}>Download overlap result</button>}
      </div>
    </div>
  </details>;
}
