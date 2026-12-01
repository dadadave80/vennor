import type { Metadata } from "next";
import Link from "next/link";
import { FlowCoverage } from "@/components/flow-coverage";
import { formatAmount } from "@/lib/evidence";
import rehearsal from "../../evidence/index-rehearsal.json";
import controls from "../../research/results/controls.json";
import study from "../../research/results/summary.json";
import styles from "./cover.module.css";

const title = "Vennor · Independent strategies. Coordinated liquidity.";
const description = "Explore how independent Uniswap v4 vaults trade with each other, keep their own limits, and settle a rebalance. Inspect a recorded execution without a wallet.";
const url = "https://usevennor.vercel.app";
const shareImage = { url: `${url}/brand/vennor-share.jpg`, width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." };

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: url },
  robots: { index: true, follow: true },
  openGraph: { type: "website", siteName: "Vennor", url, title, description, images: [shareImage] },
  twitter: { card: "summary_large_image", title, description, images: [shareImage] },
};

// The model stores rational USDC atoms. Round only where a result is printed.
function signedUsdc({ numerator, denominator }: { numerator: string; denominator: string }) {
  const n = BigInt(numerator);
  const atomsPerCent = BigInt(denominator) * 10_000n;
  const cents = ((n < 0n ? -n : n) + atomsPerCent / 2n) / atomsPerCent;
  return `${n < 0n ? "−" : "+"}${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

export default function Page() {
  const seller = rehearsal.pair.legs[0];
  const chargeCase = controls.synthetic.scenarios.find(({ name }) => name === "asymmetric_solver_charge");
  const outcome = chargeCase?.runs.find(({ order }) => order[0] === 0 && order[1] === 1);
  return (
    <main>
      <a className="skip-link" href="#how-it-works">Skip to how Vennor works</a>
      <section className={styles.cover} aria-labelledby="vennor-name">
        <header className={styles.mast}>
          <span className={styles.imprint}>
            <img src="/brand/vennor-mark.svg" width="28" height="28" alt="" />
            <span><span className={styles.context}>Liquidity coordination on </span>Uniswap v4</span>
          </span>
          <nav className={styles.navigation} aria-label="Application">
            <Link href="/workspace">Vault workspace</Link>
            <Link href="/pilot">Operator pilot</Link>
          </nav>
        </header>

        <div className={styles.art}>
          <img
            className={styles.sculpture}
            src="/brand/sculpture.webp"
            width="1536"
            height="1024"
            fetchPriority="high"
            alt="Folded cobalt fins form a V, with a vermilion shoulder suspended across a narrow cut."
          />
        </div>

        <div className={styles.signature}>
          <h1 id="vennor-name"><img src="/brand/vennor-wordmark.svg" width="472" height="110" alt="Vennor" /></h1>
          <div className={styles.pitch}>
            <p className={styles.tagline}>Independent strategies.<br />Coordinated liquidity.</p>
            <Link className={styles.cta} href="/replay">
              Replay a rebalance <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>

        <a className={styles.storyLink} href="#how-it-works">
          See how the vaults work <span aria-hidden="true">↓</span>
        </a>
      </section>

      <section className={styles.story} id="how-it-works" aria-labelledby="story-title">
        <div className={styles.storyInner}>
          <div className={styles.explanation}>
            <h2 id="story-title">When one vault buys and another sells.</h2>
            <p>Two vaults in the same Uniswap v4 pool can trade with each other during a rebalance. A solver fills the amount left over.</p>
            <p>Each curator sets their own limits and can rebalance independently. Liquidity providers keep the right to withdraw their share of both assets.</p>
            <p>A curator can also rest part of a rebalance in the pool’s hook. Public swaps in the opposite direction fill it at the pool’s price plus the fee, never below the curator’s signed limit. Its stated limits are in the repository’s flow route notes.</p>
            <Link className={styles.receiptLink} href="/evidence">Inspect the execution evidence <span aria-hidden="true">↗</span></Link>
          </div>
          <figure className={styles.receipt}>
            <figcaption>Recorded rebalance <span>Local rehearsal · Block {rehearsal.pair.blockNumber}</span></figcaption>
            <p className={styles.quantity}><strong>{formatAmount(seller.sold, 18)}</strong> WETH sold</p>
            <div className={styles.allocation} aria-hidden="true">
              <span style={{ flexGrow: Number(seller.matchedSell) }} />
              <span style={{ flexGrow: Number(seller.residualSell) }} />
            </div>
            <dl className={styles.fills}>
              <div><dt>Matched with the other vault</dt><dd>{formatAmount(seller.matchedSell, 18)} WETH</dd></div>
              <div><dt>Filled by the solver</dt><dd>{formatAmount(seller.residualSell, 18)} WETH</dd></div>
            </dl>
            <a className={styles.receiptLink} href="/recordings/index-rehearsal" download>Download rehearsal receipts</a>
          </figure>
        </div>
      </section>
      <FlowCoverage />

      {outcome && <section className={styles.decision} aria-labelledby="decision-title">
        <div className={styles.decisionInner}>
          <div className={styles.question}>
            <h2 id="decision-title">Would you take this trade?</h2>
            <p>A trade can leave the pair ahead while one vault earns less than it would alone. Compare this modeled quote with each vault’s independent route.</p>
            <Link href="/review" className={styles.reviewLink}>Review your own quotes <span aria-hidden="true">→</span></Link>
          </div>
          <div className={styles.quote}>
            <p className={styles.quoteLabel}>Combined gain <span>Synthetic quote</span></p>
            <p className={styles.quoteTotal}>{signedUsdc(outcome.totalGainQuoteAtoms)} <span>USDC</span></p>
            <details className={styles.reveal}>
              <summary>See each vault’s outcome <span aria-hidden="true">↓</span></summary>
              <dl className={styles.outcomes}>
                {outcome.gainsQuoteAtoms.map((gain, i) => <div key={i}>
                  <dt>Vault {i === 0 ? "A" : "B"}</dt>
                  <dd>{signedUsdc(gain)} <small>USDC</small></dd>
                </div>)}
              </dl>
              <p>Vault B would be better off taking its own route. This model compares both vaults at the same reference price, with A trading first on the independent route.</p>
              <a className={styles.sourceLink} href="/recordings/solver-charge" download>Download the model results</a>
            </details>
          </div>
        </div>
      </section>}
      <section className={styles.history} aria-labelledby="history-title">
        <div className={styles.historyInner}>
          <div>
            <h2 id="history-title">Do your vaults ever line up?</h2>
            <p>In one <a href="/recordings/request-hour" download>synthetic hour</a>, {study.byInput.synthetic.matchedRoots} of {study.byInput.synthetic.eligibleRoots} eligible requests matched. Check two anonymized request histories for overlapping times, sizes and prices.</p>
          </div>
          <Link href="/review#overlap" className={styles.reviewLink}>Check two histories <span aria-hidden="true">→</span></Link>
        </div>
      </section>
      <footer className={styles.proof}>
        <div className={styles.proofInner}>
          <div>
            <h2>On Unichain Sepolia</h2>
            <p>The public testnet deployment seeded both vaults with demo tokens under one operator.</p>
          </div>
          <nav aria-label="Testnet deployment evidence">
            <a href="https://unichain-sepolia.blockscout.com/tx/0x14a99d859df239f1e1be874890d48cdfca92f6ef559e97d7626ca3bdb27bf6ee">Seed transaction <span aria-hidden="true">↗</span></a>
            <a href="https://repo.sourcify.dev/1301/0xb298efd7e34550440cec9f69463f979d98642a00">Verified hook source <span aria-hidden="true">↗</span></a>
          </nav>
        </div>
      </footer>
    </main>
  );
}
