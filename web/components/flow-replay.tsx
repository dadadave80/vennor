"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ReplayFlow } from "@/lib/replay";
import { workspaceRoles } from "@/lib/workspace-roles";
import styles from "@/app/replay/flow/stage.module.css";

const roles = ["curator", "trader", "solver", "lp"] as const;

function tickRange(range: [number, number]) {
  return range.map(tick => tick.toLocaleString("en-US")).join(" to ");
}

function LedgerRow({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function StageFigure({ scene, flow }: { scene: number; flow: ReplayFlow }) {
  const { requested, flowBuy, residualBuy, received, sellAsset, buyAsset } = flow;
  if (scene === 0) return <figure className={styles.plate} data-plate="order" aria-label="Vault A’s rebalance order">
    <div className={styles.plateLabels}><span>Vault A</span><span>Curator’s terms</span></div>
    <dl className={styles.order}>
      <LedgerRow label="Offers">{requested} {sellAsset}</LedgerRow>
      <LedgerRow label="Must receive">{flow.signedMinimum ? `${flow.signedMinimum} ${buyAsset}` : "A curator-signed minimum"}</LedgerRow>
    </dl>
    <figcaption>Public swaps can fill this order. The solver settles what remains.</figcaption>
  </figure>;
  if (scene === 3) return <figure className={styles.plate} data-plate="receipt">
    <div className={styles.plateLabels}><span>Vault A</span><span>Recorded outcome</span></div>
    <div className={styles.receipt}>
      <dl>
        <LedgerRow label="From public trader">{flowBuy} {buyAsset}</LedgerRow>
        <LedgerRow label="From solver">{residualBuy} {buyAsset}</LedgerRow>
        <LedgerRow label="From peer vault">0 {buyAsset}</LedgerRow>
        <LedgerRow label="Vault A received">{received} {buyAsset}</LedgerRow>
      </dl>
    </div>
    <figcaption>{flow.rangeAfter ? "Installed range, in ticks: " + tickRange(flow.rangeAfter) + "." : "Settlement of the vault’s order."}</figcaption>
  </figure>;
  const settled = scene === 2;
  return <figure className={styles.plate} data-plate={settled ? "solver" : "swap"}>
    <div className={styles.plateLabels}><span>{settled ? "Settlement" : "Public swap"}</span><span>{settled ? "Solver fill" : "Pool fill"}</span></div>
    <div className={styles.diagram}>
      <span>{settled ? "Taken by the solver" : "Bought from the vault"}</span>
      <strong>{settled ? flow.residualSaleDisplay : flow.publicSaleDisplay} <small>{sellAsset}</small></strong>
      <div className={styles.bar} aria-hidden="true">
        <i style={{ width: `${flow.publicShare * 100}%` }} /><i />
      </div>
      <div className={styles.legend}><span>Public swap</span><span>{settled ? "Solver" : "Still to sell"}</span></div>
    </div>
    <figcaption>{settled ? "The peer vault contributes zero to this order." : `The trader receives ${sellAsset}. Vault A receives ${flowBuy} ${buyAsset}.`}</figcaption>
  </figure>;
}

export function FlowReplay({ flow, runId, presenting = false }: { flow: ReplayFlow; runId: string; presenting?: boolean }) {
  const [scene, setSceneState] = useState(0);
  const [roomForStageFirst, setRoomForStageFirst] = useState(false);
  useEffect(() => {
    if (!presenting) return;
    const roomy = window.matchMedia("(min-width: 621px) and (min-height: 701px)");
    const sync = () => setRoomForStageFirst(roomy.matches);
    sync();
    roomy.addEventListener("change", sync);
    return () => roomy.removeEventListener("change", sync);
  }, [presenting]);
  const stageFirst = !presenting || roomForStageFirst;
  const moved = useRef(false);
  /** A scene the visitor chose; the address bar's #role follows it, so a copied link opens the same scene. */
  const setScene = (next: number | ((previous: number) => number)) => {
    moved.current = true;
    setSceneState(next);
  };
  useEffect(() => {
    if (moved.current) window.history.replaceState(window.history.state, "", "#" + roles[scene]);
  }, [scene]);
  const router = useRouter();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const index = roles.findIndex(role => "#" + role === window.location.hash);
    if (index >= 0) {
      setSceneState(index);
      if (!presenting) panel.current?.scrollIntoView();
    }
  }, [presenting]);
  useEffect(() => {
    if (!presenting) return;
    function navigate(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
          (event.target instanceof HTMLElement && event.target.closest("input,textarea,select,[contenteditable=true]"))) return;
      if (event.key === "Escape") { router.replace("/replay#" + roles[scene]); return; }
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      setScene(previous => (previous + (event.key === "ArrowRight" ? 1 : roles.length - 1)) % roles.length);
    }
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, [presenting, router, scene]);
  const { requested, sellAsset, buyAsset, flowBuy, residualBuy, received, signedMinimum } = flow;
  const minimum = signedMinimum ? `${signedMinimum} ${buyAsset}` : undefined;
  const scenes = [
    {
      role: "Curator · Vault A",
      title: <>One vault has <em className={styles.quantity}>{requested} {sellAsset}</em> to sell.</>,
      body: `The curator wants to move liquidity into a new Uniswap v4 price range. ${minimum ? "The sale must bring at least " + minimum + " back to the vault." : "The curator signs a minimum return before the order can open."}`,
      label: minimum ? "Signed minimum" : "Amount offered", value: minimum || `${requested} ${sellAsset}`,
    },
    {
      role: "Public trader · Pool swap",
      title: <>The next buyer is <em>already here.</em></>,
      body: `A trader spends ${flowBuy} ${buyAsset} to buy ${sellAsset} in the pool. Vennor’s hook fills the swap from the vault’s order, inside the curator’s limit.`,
      label: "Left to sell", value: `${flow.residualSaleDisplay} ${sellAsset}`,
    },
    {
      role: "Solver · Settlement",
      title: <>Finish just <em>the remainder.</em></>,
      body: `With the curator’s second signature, the solver takes the ${sellAsset} left after the public swap. Vault A can finish its rebalance independently.`,
      label: "Solver pays Vault A", value: `${residualBuy} ${buyAsset}`,
    },
    {
      role: "Liquidity provider · Vault A",
      title: <>Did my vault <em>get its terms?</em></>,
      body: `Vault A received ${received} ${buyAsset}${flow.rangeAfter ? " and installed its new range" : ""}. A liquidity provider can trace the proceeds back to each buyer.`,
      label: minimum ? "Original minimum" : "Originally offered", value: minimum || `${requested} ${sellAsset}`,
    },
  ];
  const active = scenes[scene];
  const Heading = presenting ? "h1" : "h3";
  function moveWithKeys(event: KeyboardEvent<HTMLButtonElement>) {
    const indices: Record<string, number> = { ArrowRight: (scene + 1) % roles.length, ArrowLeft: (scene + roles.length - 1) % roles.length, Home: 0, End: roles.length - 1 };
    const next = indices[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setScene(next);
    tabs.current[next]?.focus();
  }
  const stage = <section key="stage" ref={panel} role="tabpanel" id="flow-panel" aria-labelledby={`flow-role-${scene}`} tabIndex={0}>
    <div key={scene} className={styles.stage}>
      <div className={styles.story}>
        <p className={styles.role}>{active.role}</p>
        <Heading>{active.title}</Heading>
        <p className={styles.intro}>{active.body}</p>
        <dl className={styles.fact}><LedgerRow label={active.label}>{active.value}</LedgerRow></dl>
        {scene === 2 && <div className={styles.destinations}>
          <Link prefetch={false} href="/replay/solver">Watch two solvers bid on another rebalance →</Link>
        </div>}
      </div>
      <StageFigure scene={scene} flow={flow} />
    </div>
  </section>;
  return <>
    {stageFirst && stage}
    <div className={styles.controls}>
      <div className={styles.tabs} role="tablist" aria-label="Follow the rebalance by role">
        {roles.map((role, i) => <button key={role} id={`flow-role-${i}`} role="tab" aria-selected={i === scene}
          aria-controls="flow-panel" tabIndex={i === scene ? 0 : -1} ref={button => { tabs.current[i] = button; }}
          onClick={() => setScene(i)} onKeyDown={moveWithKeys}>
          <span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>{workspaceRoles[role].name}
        </button>)}
      </div>
      <button className={styles.next} onClick={() => setScene((scene + 1) % roles.length)}>
        {scene === 3 ? "Replay from start" : "Next scene"} <b aria-hidden="true">→</b>
      </button>
    </div>
    <p className="sr-only" role="status">Scene {scene + 1} of {roles.length}. {active.role}.</p>
    {presenting ? <footer className={styles.foot}>
      <p className={styles.keyHint}>← → Change scene <span>·</span> Esc to exit</p>
      <div className={styles.destinations}><Link prefetch={false} href={"/replay#" + roles[scene]}>Exit presentation</Link>
        <Link prefetch={false} href={"/workspace?role=" + roles[scene]}>Open {workspaceRoles[roles[scene]].name.toLowerCase()} workspace →</Link></div>
    </footer> : <footer className={styles.foot}>
      <details>
        <summary>Inspect the recording</summary>
        <p>This local benchmark uses synthetic prices, tokens and solver terms. Public swaps bought exactly {flow.flowSell} {sellAsset}, then the solver took {flow.residualSell} {sellAsset}. Amounts with ≈ round to five decimal places.</p>
        <p>Run <code>{runId}</code> · Scenario <code>{flow.id}</code>. {minimum && <>The {minimum} minimum comes from the signed test input in <code>test/FlowBenchmark.t.sol</code>. </>}This recording has no public transaction hash.</p>
        <p><a href="/recordings/replay-benchmark" download>Download the benchmark JSON</a></p>
      </details>
      <div className={styles.destinations}><Link prefetch={false} href={"/replay/flow/present#" + roles[scene]}>Present replay</Link><a href="#replay">Compare vault crossing ↑</a><Link prefetch={false} href={"/workspace?role=" + roles[scene]}>Open {workspaceRoles[roles[scene]].name.toLowerCase()} workspace →</Link></div>
    </footer>}
    {!stageFirst && stage}
  </>;
}
