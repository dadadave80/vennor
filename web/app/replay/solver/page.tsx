import type { Metadata } from "next";
import Link from "next/link";
import { AppHeader } from "@/components/app-header";
import { SiteFooter } from "@/components/site-footer";
import { formatAmount, fullAmount } from "@/lib/format";
import recording from "../../../public/recordings/external-solver.json";
import { origin } from "../views";
import styles from "./solver.module.css";

const title = "Two solvers, one rebalance";
const description = "Two solvers signed competing bids for the rest of a vault’s rebalance. Compare the offers and trace the winning payment into the vault, recorded on a local Unichain Sepolia fork.";
const url = origin + "/replay/solver";
const image = { url: origin + "/recordings/external-solver-poster.jpg", width: 1008, height: 567, alt: "The curator’s and two solvers’ screens during the recorded settlement." };

export const metadata: Metadata = {
  title, description,
  alternates: { canonical: url },
  openGraph: { title: title + " · Vennor", description, url, siteName: "Vennor", type: "website", images: [image] },
  twitter: { card: "summary_large_image", title: title + " · Vennor", description, images: [image] },
};
const compact = (s: string) => s.slice(0, 6) + "…" + s.slice(-4);
/** Four decimals at most, marked ≈ when that rounds; the exact amount stays in the downloadable recording. */
const shown = (v: bigint | string, i: 0 | 1) => {
  const exact = fullAmount(BigInt(v), recording.decimals[i]), short = formatAmount(BigInt(v), recording.decimals[i], 4);
  return (short === exact ? short : "≈" + short) + " " + recording.symbols[i];
};
const sell = (v: string) => shown(v, 0);
const buy = (v: bigint | string) => shown(v, 1);

export default function ExternalSolverReplay() {
  const { settlement, quotes } = recording;
  const ranked = [...quotes].sort((a, b) => BigInt(a.offeredBuy) === BigInt(b.offeredBuy) ? 0 : BigInt(a.offeredBuy) > BigInt(b.offeredBuy) ? -1 : 1);
  const total = BigInt(settlement.flowBuy) + BigInt(settlement.paidBuy);
  const winner = ranked.find(q => q.digest === recording.acceptedQuote)!;
  return <>
    <a className="skip-link" href="#receipt">Skip to settlement receipt</a>
    <AppHeader current="/replay" />
    <main className={styles.page}>
      <header className={styles.mast}>
        <Link href="/replay/flow#solver" prefetch={false}>← Follow the rebalance</Link>
        <span>Recorded Unichain Sepolia fork · Test assets</span>
      </header>
      <h1>Two solvers priced{" "}<br />the same remainder.</h1>
      <p className={styles.lead}>A trader had already bought part of Vault A’s {sell(recording.sellAmount)} order. The curator invited two independent wallets to bid for the rest.</p>
      <div className={styles.spread}>
        <section aria-labelledby="offers">
          <h2 id="offers">The bids</h2>
          <p>Both solvers quoted for the same <strong title={fullAmount(BigInt(settlement.remainingSell), recording.decimals[0]) + " " + recording.symbols[0]}>{sell(settlement.remainingSell)}</strong>. Each signed the amount it would pay the vault.</p>
          <ul className={styles.bids}>{ranked.map(q => <li key={q.digest} data-selected={q.digest === recording.acceptedQuote}>
            <div><span>{q.digest === recording.acceptedQuote ? "Selected offer" : "Other offer"}</span>
              <strong>{buy(q.offeredBuy)}</strong></div>
            <code title={q.solver}>{compact(q.solver)}</code>
          </li>)}</ul>
          <p className={styles.note}>The selected solver offered {buy(BigInt(winner.offeredBuy) - BigInt(ranked[1].offeredBuy))} more for the same inventory.</p>
        </section>
        <section className={styles.ticket} id="receipt" aria-labelledby="receipt-title">
          <div className={styles.stub}><span>Vault A</span><span>Block {Number(settlement.blockNumber).toLocaleString("en-US")}</span></div>
          <h2 id="receipt-title">Received by the vault</h2>
          <p className={styles.total}>{formatAmount(total, recording.decimals[1], 4)} <small>{recording.symbols[1]}</small></p>
          <dl>
            <div><dt>Public swap</dt><dd>{buy(settlement.flowBuy)}</dd></div>
            <div><dt>Winning solver</dt><dd>{buy(settlement.paidBuy)}</dd></div>
            <div><dt>Curator’s minimum for the full order</dt><dd>{buy(recording.minimumBuy)}</dd></div>
          </dl>
          <details><summary>Inspect the mined settlement</summary>
            <p className={styles.forkNote}>Local fork: these hashes are not on the public explorer.</p>
            <p>Solver wallet <code>{winner.solver}</code></p><p>Transaction <code>{settlement.hash}</code></p>
            <p>The curator’s browser independently verified the clearinghouse call, events and token transfers.</p>
            <a href="/recordings/external-solver.json" download>Download the signed bids and receipt ↓</a>
          </details>
        </section>
      </div>
      <section className={styles.film} aria-labelledby="walkthrough-title">
        <header>
          <div>
            <h2 id="walkthrough-title">Watch the wallets at work.</h2>
            <p id="walkthrough-caption">A silent, 35-second walkthrough edited from the curator’s and both solvers’ screens during this settlement. The recording shows exact token amounts to 18 decimals; the figures above are the same values, rounded.</p>
          </div>
          <a href="/recordings/external-solver.mp4" download>Download MP4 ↓</a>
        </header>
        <video controls playsInline preload="none" width="1440" height="810" poster="/recordings/external-solver-poster.jpg"
          aria-labelledby="walkthrough-title" aria-describedby="walkthrough-caption">
          <source src="/recordings/external-solver.mp4" type="video/mp4" />
          <track kind="captions" src="/recordings/external-solver.vtt" srcLang="en" label="English" />
          <a href="/recordings/external-solver.mp4">Download the walkthrough</a>
        </video>
        <details>
          <summary>Read the walkthrough transcript</summary>
          <ol>
            <li><strong>0:00 · Request.</strong> A trader has bought part of Vault A’s {sell(recording.sellAmount)} sale. The curator asks solvers to price the remaining {sell(settlement.remainingSell)}.</li>
            <li><strong>0:05 · Bids.</strong> One wallet signs an offer of {buy(ranked[1].offeredBuy)}. A second wallet offers {buy(winner.offeredBuy)} for the same inventory.</li>
            <li><strong>0:14 · Selection.</strong> The curator selects the higher price and privately authorizes that wallet to settle.</li>
            <li><strong>0:20 · Payment.</strong> The winning solver approves the exact payment, simulates the call and submits the transaction.</li>
            <li><strong>0:28 · Receipt.</strong> The curator verifies the mined transfers. Vault A received {buy(settlement.flowBuy)} from the public swap and {buy(settlement.paidBuy)} from the solver, for a total of {buy(total)}.</li>
          </ol>
        </details>
      </section>
      <footer><Link prefetch={false} className={styles.action} href="/workspace?role=solver#external-solvers">Open the solver workspace →</Link>
        <Link prefetch={false} href="/workspace?role=curator#external-solvers">See the curator’s side →</Link>
        <a href="/solver-integration.md">Integrate a solver ↗</a></footer>
    </main>
    <SiteFooter />
  </>;
}
