import type { Metadata } from "next";
import Link from "next/link";
import { FlowCoverage } from "@/components/flow-coverage";
import { buildReplay } from "@/lib/replay";
import evidence from "../public/evidence.json";
import controls from "../../research/results/controls.json";
import study from "../../research/results/summary.json";
import styles from "./cover.module.css";

const title = "Vennor · Independent strategies. Coordinated liquidity.";
const description = "See how one Uniswap v4 swap helps a curator rebalance a vault. Follow the recorded trade or connect your wallet to the funded testnet pair.";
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
  const flow = buildReplay(evidence)?.flow;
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
              <Link href="/evidence">Evidence</Link>
              <Link href="/workspace" className={styles.openApp}>Open app <span aria-hidden="true">↗</span></Link>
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
            <Link className={styles.cta} href="/replay/flow">
              Follow one rebalance <span aria-hidden="true">→</span>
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
            <h2 id="story-title">One swap does two jobs.</h2>
            <p>A trader buys from the pool. The vault sells inventory it needs to move into a new price range. Vennor’s hook connects the two when the price meets the curator’s terms.</p>
            <p>Two vaults can also trade with each other when their strategies line up. Each curator signs for their own vault. A solver supplies what remains.</p>
            <Link className={styles.receiptLink} href="/replay">Compare the two-vault route <span aria-hidden="true">→</span></Link>
          </div>
          {flow && <figure className={styles.receipt}>
            <figcaption>Vault A’s order <span>Recorded benchmark · Test assets</span></figcaption>
            <p className={styles.quantity}><strong>{flow.requested}</strong> {flow.sellAsset} sold</p>
            <div className={styles.allocation} aria-hidden="true">
              <span style={{ flexGrow: flow.publicShare }} />
              <span style={{ flexGrow: 1 - flow.publicShare }} />
            </div>
            <dl className={styles.fills}>
              <div><dt>Bought by the public trader</dt><dd>{flow.publicSaleDisplay} {flow.sellAsset}</dd></div>
              <div><dt>Filled by the solver</dt><dd>{flow.residualSaleDisplay} {flow.sellAsset}</dd></div>
            </dl>
            <a className={styles.receiptLink} href="/recordings/replay-benchmark" download>Download the benchmark</a>
          </figure>}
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
            <Link href="/workspace">Open the vaults <span aria-hidden="true">→</span></Link>
            <a href="https://sepolia.uniscan.xyz/tx/0x6c86da62d020d6507c9d36c3a0da25b5753cb5266c7fc45cc471d3e986de208b">Seed transaction <span aria-hidden="true">↗</span></a>
            <a href="https://repo.sourcify.dev/1301/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8">Verified hook source <span aria-hidden="true">↗</span></a>
          </nav>
        </div>
      </footer>
    </main>
  );
}
