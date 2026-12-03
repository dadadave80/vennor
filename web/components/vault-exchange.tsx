import { useId, useState, type CSSProperties } from "react";
import { fullAmount } from "@/lib/format";
import type { RunFlow, VaultLeg } from "@/lib/workspace-run";
import styles from "./run-rebalance.module.css";

/** Two engraved vaults. All amounts and transfer directions are rendered as selectable text. */
function VaultDrawing({ round }: { round?: boolean }) {
  const id = useId();
  const face = `url(#${id}-face)`;
  const rim = `url(#${id}-rim)`;
  return <svg viewBox="0 0 180 141" className={styles.vaultDrawing} aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={id + "-face"} x1="0" y1="0" x2="1" y2=".8" gradientUnits="objectBoundingBox">
        <stop stopColor="var(--metal-glint)" /><stop offset=".4" stopColor="var(--metal-light)" />
        <stop offset="1" stopColor="var(--metal-mid)" />
      </linearGradient>
      <linearGradient id={id + "-rim"}>
        <stop stopColor="var(--metal-dark)" /><stop offset=".28" stopColor="var(--metal-mid)" />
        <stop offset=".58" stopColor="var(--metal-dark)" /><stop offset=".92" stopColor="var(--metal-mid)" />
      </linearGradient>
      {round ? <g id={id + "-plate"}>
        <path d="M25 48 A65 25 0 0 0 155 48 V55 A65 25 0 0 1 25 55Z" fill={rim} />
        <ellipse cx="90" cy="48" rx="65" ry="25" fill={face} />
        <path d="M30 55 C53 77 126 79 149 56" fill="none" stroke="var(--metal-glint)" strokeOpacity=".65" />
      </g> : <g id={id + "-plate"}>
        <path d="m18 48 70 30 73-34v8L88 87 18 56Z" fill={rim} />
        <path d="M18 48 90 16l71 28-73 34Z" fill={face} />
        <path d="m18 48 70 30 73-34 M88 78v8" fill="none" stroke="var(--metal-glint)" strokeOpacity=".8" />
      </g>}
    </defs>
    <ellipse cx="91" cy="122" rx="68" ry="10" fill="currentColor" opacity=".09" />
    <g stroke="var(--metal-dark)" strokeWidth="1" strokeLinejoin="round">
      {[37, 25, 13, 1].map((offset, index) => <g key={offset} transform={`translate(0 ${offset})`}>
        <use href={`#${id}-plate`} className={styles.plate} style={{ "--lift": -index * 2 + "px" } as CSSProperties} />
      </g>)}
      <g className={styles.plate} style={{ "--lift": "-6px" } as CSSProperties}>
      {round ? <>
        <ellipse cx="90" cy="48" rx="48" ry="17.5" fill="none" strokeOpacity=".5" />
        <ellipse cx="90" cy="48" rx="35" ry="13" fill={rim} />
        <path d="M58 53c14-14 49-16 64-1-13 12-49 13-64 1Z" fill="var(--metal-dark)" />
        <ellipse cx="90" cy="48" rx="36" ry="13.8" fill="none" stroke="var(--metal-glint)" />
        <path d="m37 44 8 1m89 5 9 1m-78-19 4 3m47 26 5 3m-32-32v3" fill="none" strokeOpacity=".65" />
      </> : <>
        <path d="m39 49 51-23 51 20-53 24Z" fill="none" strokeOpacity=".55" />
        <path d="m53 49 37-16 37 14-39 18Z" fill={rim} />
        <path d="m63 53 28-13 27 11-30 14Z" fill="var(--metal-dark)" />
        <path d="m53 49 37-16 37 14-39 18Z" stroke="var(--metal-glint)" fill="none" />
        <path d="m30 48 5 2m110-5 6-3m-65-19 5 2m-7 45 5 2" fill="none" strokeOpacity=".7" />
      </>}
      </g>
    </g>
  </svg>;
}

type Vault = "A" | "B";
type ExchangePhase = "preview" | "pending" | "unknown" | "settled";
const phaseLabels = { preview: "Expected fills", pending: "Awaiting receipt", unknown: "Receipt unavailable", settled: "Confirmed fills" };

function VaultAmounts({ vault, leg, settled, trace }: { vault: Vault; leg?: VaultLeg; settled: boolean; trace?: Vault }) {
  const name = "Vault " + vault;
  return <section className={styles.leg} aria-label={name}>
    <h3><span aria-hidden="true" />{name}</h3>
    <dl>{([["sends", settled ? "Sent" : "Sends"], ["receives", settled ? "Received" : "Receives"]] as const).map(([key, label]) =>
      <div key={key} data-traced={!!trace && (trace === vault) === (key === "sends")}>
        <dt>{label}</dt><dd>{leg ? <span className={styles.amount} key={leg[key].symbol + leg[key].amount}>
          {fullAmount(leg[key].amount, 18)} <small>{leg[key].symbol}</small>
        </span> : "—"}</dd>
      </div>
    )}</dl>
  </section>;
}

export function VaultExchange({ flow, phase, freshFill, note }: {
  flow?: RunFlow; phase: ExchangePhase; freshFill: boolean; note: string;
}) {
  const caption = useId();
  const [pinned, setPinned] = useState<Vault>();
  const [hovered, setHovered] = useState<Vault>();
  const trace = flow && (pinned ?? hovered);
  const pinnedTransfer = pinned === "A" ? flow?.vaultA.sends : pinned === "B" ? flow?.vaultB.sends : undefined;
  const settled = phase === "settled";
  function vaultButton(vault: Vault) {
    const other = vault === "A" ? "B" : "A";
    return <button type="button" className={vault === "A" ? styles.vaultA : styles.vaultB}
      aria-label={`Trace transfer from Vault ${vault} to Vault ${other}`} aria-pressed={!!flow && pinned === vault}
      disabled={!flow} data-traced={trace === vault}
      onPointerEnter={e => { if (e.pointerType === "mouse") setHovered(vault); }}
      onPointerLeave={() => setHovered(undefined)}
      onClick={() => { setPinned(pinned === vault ? undefined : vault); setHovered(undefined); }}>
      <VaultDrawing round={vault === "B"} />
      <span className={styles.traceLabel}>Trace {vault} → {other}</span>
    </button>;
  }
  return <figure id="vault-exchange" tabIndex={-1} className={styles.figure} aria-labelledby={caption}
    data-phase={phase} data-fresh-fill={freshFill} data-trace={trace}
    onKeyDown={e => { if (e.key === "Escape") { setPinned(undefined); setHovered(undefined); } }}>
    <figcaption className={styles.figureHeader}>
      <h2 id={caption}>Vault exchange</h2>
      <span className={styles.phase} role="status"><i aria-hidden="true" />{phaseLabels[phase]}</span>
    </figcaption>
    <div className={styles.field}>
      <div className={styles.study}>
        {vaultButton("A")}
        <div className={styles.routes} aria-hidden="true">
          <span className={styles.outbound}>{flow ? fullAmount(flow.vaultA.sends.amount, 18) + " " + flow.vaultA.sends.symbol : "—"}<i><b /></i></span>
          <span className={styles.inbound}><i><b /></i>{flow ? fullAmount(flow.vaultB.sends.amount, 18) + " " + flow.vaultB.sends.symbol : "—"}</span>
        </div>
        {vaultButton("B")}
      </div>
      <div className={styles.ledger}>
        <VaultAmounts vault="A" leg={flow?.vaultA} settled={settled} trace={trace} />
        <VaultAmounts vault="B" leg={flow?.vaultB} settled={settled} trace={trace} />
      </div>
    </div>
    <span className="sr-only" role="status">{pinnedTransfer &&
      `Tracing ${fullAmount(pinnedTransfer.amount, 18)} ${pinnedTransfer.symbol} from Vault ${pinned} to Vault ${pinned === "A" ? "B" : "A"}.`}</span>
    <p className={styles.figureNote}>{note}</p>
  </figure>;
}
