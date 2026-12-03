import type { Metadata } from "next";
import Link from "next/link";
import { ThemePicker } from "@/components/theme-picker";
import { destinations } from "@/components/app-header";
import { FlowCoverage } from "@/components/flow-coverage";
import { LiveContracts, MandateLink, RoleCards } from "@/components/home-live";
import { PairObserver } from "@/components/pair-observer";
import { PublicActivity } from "@/components/public-activity";
import { SiteFooter } from "@/components/site-footer";
import { sourceUrl, txUrl } from "@/lib/chain";
import { cohortDeployment, workspaceDeployment } from "@/lib/deployment";
import { formatBps } from "@/lib/format";
import { buildReplay } from "@/lib/replay";
import { siteUrl } from "@/lib/site";
import evidence from "../public/evidence.json";
import study from "./recordings/request-hour/recording.json";
import controls from "./recordings/solver-charge/recording.json";
import styles from "./cover.module.css";

const title = "Vennor · Independent strategies. Coordinated liquidity.";
const description = "See how one Uniswap v4 swap helps a curator rebalance a vault. Follow a recorded rebalance, then watch the live pair on Unichain Sepolia.";
const url = siteUrl;
const shareImage = { url: `${url}/brand/vennor-share.jpg`, width: 1200, height: 630, alt: "Vennor’s cobalt Split V sculpture and wordmark on blue paper." };
// The bundled flow pair's seed deposit.
const seedTx = "0x6c86da62d020d6507c9d36c3a0da25b5753cb5266c7fc45cc471d3e986de208b";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: url },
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

export default async function Page() {
  const [trading, cohort] = await Promise.all([
    workspaceDeployment().catch(() => null),
    cohortDeployment().catch(() => undefined),
  ]);
  const manifest = trading?.manifest;
  const flags = {
    hasFaucet: !!(manifest?.faucet ?? cohort?.manifest.faucet),
    hasCohort: !!cohort,
    hasKeeper: !!manifest?.keeper,
  };
  const limits = manifest?.vaults[0]?.policy;
  const explorable = manifest && trading.publicNetwork ? manifest : undefined;
  const contracts = explorable ? [
    { label: "Vennor hook", address: explorable.hook, source: true },
    { label: "Clearinghouse", address: explorable.clearinghouse, source: true },
    ...explorable.vaults.map((v, i) => ({ label: `Vault ${i === 0 ? "A" : "B"}`, address: v.vault, source: true })),
    { label: "Vault factory", address: explorable.factory, source: true },
    ...(explorable.faucet ? [{ label: "Demo token faucet", address: explorable.faucet, source: true }] : []),
    { label: "Uniswap v4 PoolManager", address: explorable.manager, source: false },
  ] : [];
  const flow = buildReplay(evidence)?.flow;
  const chargeCase = controls.scenarios.find(({ name }) => name === "asymmetric_solver_charge");
  const outcome = chargeCase?.runs.find(({ order }) => order[0] === 0 && order[1] === 1);
  return (
    <>
    <main>
      <a className="skip-link" href="#how-it-works">Skip to how Vennor works</a>
      <section className={styles.cover} aria-labelledby="vennor-name">
        <header className={styles.mast}>
          <span className={styles.imprint}>
            <span className={styles.context}>Liquidity coordination on Uniswap v4</span>
          </span>
          <nav className={styles.navigation} aria-label="Application">
            {destinations.map(d => (
              <Link key={d.href} href={d.href} className={styles.destination} prefetch={false}>
                <span className={styles.full}>{d.label}</span><span className={styles.compact}>{d.compact}</span>
              </Link>
            ))}
          </nav>
          <div className={styles.actions}>
            <ThemePicker />
            <Link prefetch={false} href="/workspace" className={styles.openApp}>Open app <span aria-hidden="true">→</span></Link>
          </div>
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
          <h1 id="vennor-name"><span className="sr-only">Vennor</span><span className={styles.wordmark} aria-hidden="true" /></h1>
          <div className={styles.pitch}>
            <p className={styles.tagline}>Independent strategies.<br />Coordinated liquidity.</p>
            <p className={styles.pitchLine}>Two curated Uniswap v4 vaults rebalance through one hook: public swaps fill their orders first, and solvers bid for what remains.</p>
            <Link className={styles.cta} href="/replay/flow" prefetch={false}>
              Follow one rebalance <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>

        <a className={styles.storyLink} href="#live">
          See it live on Unichain Sepolia <span aria-hidden="true">↓</span>
        </a>
      </section>

      <section className={styles.story} id="how-it-works" aria-labelledby="story-title">
        <div className={styles.storyInner}>
          <div className={styles.explanation}>
            <h2 id="story-title">One swap does two jobs.</h2>
            <p>A trader buys from the pool. The vault sells inventory it needs to move into a new price range. Vennor’s hook connects the two when the price meets the curator’s terms.</p>
            <p>Two vaults can also trade with each other when their strategies line up. Each curator signs for their own vault. A solver supplies what remains.</p>
            <Link prefetch={false} className={styles.receiptLink} href="/replay">Compare the two-vault route <span aria-hidden="true">→</span></Link>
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

      <section className={styles.features} aria-labelledby="features-title">
        <div className={styles.featuresInner}>
          <h2 id="features-title">What Vennor coordinates</h2>
          <ul className={styles.featureList}>
            <li>
              <h3>Flow fill</h3>
              <p>A vault rests its rebalance order in the pool. Ordinary swaps buy from it through the hook when the price meets the curator’s terms.</p>
              <Link className={styles.reviewLink} href="/replay/flow" prefetch={false}>Watch a swap fill it <span aria-hidden="true">→</span></Link>
            </li>
            <li>
              <h3>Crossing</h3>
              <p>When two vaults need opposite trades, they settle with each other first, so less inventory has to leave the pair.</p>
              <Link prefetch={false} className={styles.reviewLink} href="/replay">See the vaults cross <span aria-hidden="true">→</span></Link>
            </li>
            <li>
              <h3>Solver quotes</h3>
              <p>Solvers sign competing quotes for whatever the public flow left. The best valid quote settles against the vault’s limits.</p>
              <Link prefetch={false} className={styles.reviewLink} href="/replay/solver">Watch two solvers bid <span aria-hidden="true">→</span></Link>
            </li>
            <li>
              <h3>Mandate and in-kind exit</h3>
              <p>Each vault enforces a fixed mandate on chain, and the curator can only rebalance inside it. Liquidity providers withdraw both assets in kind.</p>
              {limits && <details className={styles.mandate}>
                <summary>Vault A’s mandate on the live pair</summary>
                <dl className={styles.limits}>
                  <div><dt>Range width</dt><dd>{Number(limits.minWidth).toLocaleString("en-US")}–{Number(limits.maxWidth).toLocaleString("en-US")} ticks</dd></div>
                  <div><dt>Maximum cost per rebalance</dt><dd>{formatBps(BigInt(limits.maxActionCostBps))}</dd></div>
                  <div><dt>Minimum time between rebalances</dt><dd>{Number(limits.minRebalanceInterval).toLocaleString("en-US")} s</dd></div>
                </dl>
              </details>}
              <MandateLink flags={flags} />
            </li>
          </ul>
        </div>
      </section>

      <section className={styles.live} id="live" aria-labelledby="live-title">
        <div className={styles.liveInner}>
          <div className={styles.liveLead}>
            <h2 id="live-title">Live on Unichain Sepolia</h2>
            <p>The replays are recordings: the rebalance benchmark ran on a local Uniswap v4 core with mock tokens, and the two-solver take on a Unichain Sepolia fork. The pair below is live and shows its real onchain state.</p>
          </div>
          <PairObserver headingLevel={3} />
          {explorable && <section aria-labelledby="contracts-title">
            <h3 id="contracts-title" className={styles.liveHeading}>Contracts</h3>
            <LiveContracts contracts={contracts} tokens={explorable.currencies} />
          </section>}
          <PublicActivity headingLevel={3} />
          <nav className={styles.proof} aria-label="Testnet deployment links">
            <Link prefetch={false} href="/workspace">Open the live pair <span aria-hidden="true">→</span></Link>
            {explorable && <>
              <a href={txUrl(seedTx)}>Seed transaction <span aria-hidden="true">↗</span></a>
              <a href={sourceUrl(explorable.hook)}>Verified hook source <span aria-hidden="true">↗</span></a>
            </>}
          </nav>
        </div>
      </section>

      <section className={styles.start} aria-labelledby="start-title">
        <div className={styles.startInner}>
          <h2 id="start-title">Start as…</h2>
          <p>Each card reads the live pair. When the pair can take that role’s action now, the card opens the workspace. When it can’t, the card links to the recorded version and says why.</p>
          <RoleCards flags={flags} />
        </div>
      </section>
      {outcome && <section className={styles.decision} aria-labelledby="decision-title">
        <div className={styles.decisionInner}>
          <div className={styles.question}>
            <h2 id="decision-title">Would you take this trade?</h2>
            <p>A trade can leave the pair ahead while one vault earns less than it would alone. Compare this modeled quote with each vault’s independent route.</p>
            <Link prefetch={false} href="/review" className={styles.reviewLink}>Review your own quotes <span aria-hidden="true">→</span></Link>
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
          <Link prefetch={false} href="/review#overlap" className={styles.reviewLink}>Check two histories <span aria-hidden="true">→</span></Link>
        </div>
      </section>
      <FlowCoverage />
    </main>
    <SiteFooter />
    </>
  );
}
