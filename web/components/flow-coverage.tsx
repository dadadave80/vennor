import cover from "@/app/cover.module.css";
import { bps, day, duration, percent, readFlowCoverage, usd, whole } from "@/lib/flow-coverage";
import data from "../public/flow-coverage.json";
import styles from "./flow-coverage.module.css";

// Parsed at build time, so a file without its caveats fails the build instead of rendering.
const study = readFlowCoverage(data);

export function FlowCoverage() {
  const { totals, windows, pools } = study;
  const longest = windows[windows.length - 1];
  return (
    <section className={styles.section} aria-labelledby="flow-coverage-title">
      <div className={cover.decisionInner}>
        <div className={styles.lead}>
          <h2 id="flow-coverage-title">Research: does public flow exist?</h2>
          <p>
            The study covers {study.days} days of {study.venue} history on {study.chain}, {day(study.fromUtc)} to {day(study.toUtc)},
            in {pools.length} pools: {whole(totals.rebalances)} rebalances by {whole(totals.managers)} managers.
            The {whole(totals.legs)} legs, the trades inside those rebalances, come from {whole(totals.managersWithLegs)} of those
            managers and are worth {usd(totals.legUsd)}. {whole(totals.inferredLegs)} of the {whole(totals.legs)} legs
            ({percent(totals.inferredLegUsdShare)} of leg USD) are inferred from position changes, not observed as swaps.
          </p>
        </div>
        <div className={styles.lead}>
          <p>
            Coverage is the USD-weighted share of a leg’s sold amount matched by public swaps in the same pool that take the
            sold token out of the pool, in the minutes after the leg. The placebo is the same measure over the minutes before it.
          </p>
          <p>
            Placebo coverage is higher than measured coverage in {study.placeboHigher} of the {study.cells} pool and window
            cells, marked <span className={styles.marker} aria-hidden="true" /> in the tables.
          </p>
          <p>The study measures coverage and the cost managers paid. It does not measure savings.</p>
          <a className={cover.sourceLink} href="/flow-coverage.json" download>Download the study figures</a>
        </div>
      </div>

      <details className={styles.body}>
        <summary>Pool tables and caveats <span aria-hidden="true">↓</span></summary>
        <div className={styles.pools}>
          {pools.map(pool => (
            <section className={styles.pool} key={pool.key} aria-labelledby={`coverage-${pool.key}`}>
              <h3 id={`coverage-${pool.key}`}>{pool.label}</h3>
              <p className={styles.legs}>{whole(pool.legs)} legs · {usd(pool.legUsd)}</p>
              <table>
                <caption className="sr-only">Share of leg USD covered by public swaps in {pool.label}</caption>
                <thead>
                  <tr><th scope="col">Within</th><th scope="col">After the leg</th><th scope="col">Before, placebo</th></tr>
                </thead>
                <tbody>
                  {windows.map(w => {
                    const after = pool.swapFlowCoverage[w], before = pool.placeboCoverage[w];
                    return (
                      <tr key={w}>
                        <th scope="row">{w} min</th>
                        <td>{percent(after)}</td>
                        <td className={before > after ? styles.higher : undefined}>
                          {percent(before)}{before > after && <span className="sr-only"> (higher than after)</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <dl className={styles.facts}>
                <div><dt>Median time to full cover</dt><dd>{duration(pool.medianSecondsToFullCover)}</dd></div>
                <div>
                  <dt>Nettable against another manager’s opposite leg within {longest}&nbsp;min</dt>
                  <dd>{percent(pool.peerNetting[longest], 2)}</dd>
                </div>
                <div>
                  <dt>Cost paid on same-pool legs, USD-weighted</dt>
                  <dd>{bps(pool.samePoolCost.weightedBps)} <small>{whole(pool.samePoolCost.legs)} legs, {usd(pool.samePoolCost.legUsd)}</small></dd>
                </div>
                <div>
                  <dt>Leg USD inferred from position changes</dt>
                  <dd>{percent(pool.inferredLegUsdShare)} <small>{whole(pool.inferredLegs)} legs</small></dd>
                </div>
              </dl>
            </section>
          ))}
        </div>

        <div className={styles.caveats}>
          <h3>Caveats</h3>
          <ul>{study.caveats.map(caveat => <li key={caveat}>{caveat}</li>)}</ul>
          <p className={styles.source}>
            {study.chain} blocks {study.fromBlock.toLocaleString("en-US")} to {study.toBlock.toLocaleString("en-US")}.
            Exported from the study summary with SHA-1 <code>{study.generatedFrom.slice(0, 12)}</code>.
          </p>
        </div>
      </details>
    </section>
  );
}
