import { useId } from "react";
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
      {[37, 25, 13, 1].map(offset => <use key={offset} href={`#${id}-plate`} transform={`translate(0 ${offset})`} />)}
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
  </svg>;
}

function VaultAmounts({ name, leg, settled }: { name: string; leg?: VaultLeg; settled: boolean }) {
  return <section className={styles.leg} aria-label={name}>
    <h3><span aria-hidden="true" />{name}</h3>
    <dl>{([["sends", settled ? "Sent" : "Sends"], ["receives", settled ? "Received" : "Receives"]] as const).map(([key, label]) =>
      <div key={key}><dt>{label}</dt><dd>{leg ? <>{fullAmount(leg[key].amount, 18)} <small>{leg[key].symbol}</small></> : "—"}</dd></div>
    )}</dl>
  </section>;
}

export function VaultExchange({ flow, settled, pending, note }: {
  flow?: RunFlow; settled: boolean; pending: boolean; note: string;
}) {
  const caption = useId();
  return <figure className={styles.figure} aria-labelledby={caption} data-settled={settled}>
    <figcaption className={styles.figureHeader}>
      <h2 id={caption}>Vault exchange</h2>
      <span className={styles.phase} role="status"><i aria-hidden="true" />{settled ? "Confirmed fills" : pending ? "Awaiting receipt" : "Expected fills"}</span>
    </figcaption>
    <div className={styles.field}>
      <div className={styles.study} aria-hidden="true">
        <div className={styles.vaultA}><VaultDrawing /></div>
        <div className={styles.routes}>
          <span className={styles.outbound}>{flow ? fullAmount(flow.vaultA.sends.amount, 18) + " " + flow.vaultA.sends.symbol : "—"}<i /></span>
          <span className={styles.inbound}><i />{flow ? fullAmount(flow.vaultB.sends.amount, 18) + " " + flow.vaultB.sends.symbol : "—"}</span>
        </div>
        <div className={styles.vaultB}><VaultDrawing round /></div>
      </div>
      <div className={styles.ledger}>
        <VaultAmounts name="Demo vault A" leg={flow?.vaultA} settled={settled} />
        <VaultAmounts name="Demo vault B" leg={flow?.vaultB} settled={settled} />
      </div>
    </div>
    <p className={styles.figureNote}>{note}</p>
  </figure>;
}
