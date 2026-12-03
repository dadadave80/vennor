import Link from "next/link";
import { chargeDisplay, type Replay, type ReplayRoute } from "@/lib/replay";
import { cardPath, viewPath, views, type ReplayView } from "@/app/replay/views";
import { ribbonInks, ribbonPaths } from "@/app/replay/ribbons";
import styles from "@/app/replay/replay.module.css";

function modeUrl(same: boolean, enabled: boolean) {
  return viewPath(views.find(v => v.same === same && v.enabled === enabled)!);
}

function Choice({ href, active, children }: { href: string; active: boolean; children: string }) {
  return <Link href={href} scroll={false} prefetch={false} aria-current={active ? "true" : undefined}>{children}</Link>;
}

function Ribbons({ route }: { route: ReplayRoute }) {
  return <svg className={styles.ribbons} viewBox="0 0 800 188" preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <defs>{ribbonInks.map(ink => <linearGradient key={ink.id} id={ink.id} x1="0" y1="0" x2={ink.x2} y2="1">
      {ink.stops.map(s => <stop key={s.offset} offset={s.offset} stopColor={s.color} />)}
    </linearGradient>)}</defs>
    {ribbonPaths(route).map(({ ink, surface, threads }, index) => <g key={index}>
      <path d={surface} fill={`url(#${ink})`} stroke="#18213b" strokeWidth="1" />
      <path d={threads} fill="none" stroke="#121b39" strokeOpacity=".66" strokeWidth="1.15" />
    </g>)}
  </svg>;
}

export function RebalanceReplay({ replay, view }: { replay: Replay; view: ReplayView }) {
  const { same, enabled } = view;
  const runs = same ? replay.sameDirection : replay.opposing;
  const route = enabled ? runs.enabled : runs.disabled;
  const [a, b] = route.vaults;
  const mode = enabled ? "On" : "Off";
  const noReduction = runs.externalReduction === "0%";
  const moreExternal = runs.externalReduction.startsWith("-");
  return <>
    <div className={styles.controls}>
      {replay.flow && <Link className={styles.action} href="/replay/flow" prefetch={false}>Follow a public swap <span aria-hidden="true">→</span></Link>}
      <nav className={styles.choice} aria-label="Vault order directions">
        <span>Vault orders</span>
        <div>
          <Choice href={modeUrl(false, enabled)} active={!same}>Opposing</Choice>
          <Choice href={modeUrl(true, enabled)} active={same}>Same direction</Choice>
        </div>
      </nav>
      <nav className={styles.choice} aria-label="Crossing mode">
        <span>Crossing</span>
        <div>
          <Choice href={modeUrl(same, true)} active={enabled}>On</Choice>
          <Choice href={modeUrl(same, false)} active={!enabled}>Off</Choice>
        </div>
      </nav>
    </div>

    <figure className={styles.instrument} aria-label={`${same ? "Same-direction" : "Opposing"} orders, crossing ${mode.toLowerCase()}`}>
      <div className={styles.sources}>
        {route.vaults.map((v, i) => <div key={v.name}>
          <span className={styles.sourceName}><i className={i === 0 ? styles.cobalt : styles.vermilion} />{v.name} sells</span>
          <strong>{v.sold} <span>{v.sellAsset}</span></strong>
        </div>)}
      </div>
      <Ribbons route={route} />
      <div className={styles.destinations}>
        <div>
          <span>Between the vaults</span>
          <strong>{route.matchedWeth} <span>WETH</span></strong>
          {route.matchedWeth !== "0" && <small>for {a.sellAsset === "USDC" ? a.matchedSell : a.matchedBuy} USDC</small>}
        </div>
        <div>
          <span>Through the solver</span>
          <strong>{route.externalWeth} <span>WETH equiv.</span></strong>
        </div>
      </div>
      <figcaption className={styles.caption}>
        <span>{same
          ? `Both vaults sell ${a.sellAsset}, so their orders have no overlap.`
          : route.matchedWeth !== "0"
            ? `${a.name} sells ${a.matchedSell} ${a.sellAsset} to ${b.name}. The solver fills the remaining order volume.`
            : enabled ? "These orders settle without a match." : "With crossing off, the solver fills both orders in full."}</span>
        <a className={styles.download} href={cardPath(view, "svg")} download>Download replay card <span aria-hidden="true">↓</span></a>
      </figcaption>
    </figure>

    <section className={styles.comparison} aria-labelledby="comparison-heading">
      <div className={styles.conclusion}>
        <h2 id="comparison-heading">{noReduction ? "The solver handles the same amount." : moreExternal ? "More inventory leaves the pair." : "Less inventory leaves the pair."}</h2>
        <p>{noReduction
          ? `The solver handles ${runs.enabled.externalWeth} WETH equivalent in both recordings. Compare each vault’s charged cost and the gas used in each call.`
          : `Enabling crossing routes ${runs.externalReduction.replace(/^-/, "")} ${moreExternal ? "more" : "less"} inventory through the solver. Compare what each vault paid and the gas used in each call.`}</p>
        <Link prefetch={false} href="/review" className={styles.action}>Review your own quotes <span aria-hidden="true">→</span></Link>
      </div>
      <div className={styles.ledger}>
        <table>
          <caption>Paired benchmark comparison</caption>
          <thead><tr><th scope="col">Measurement</th>
            <th scope="col" className={enabled ? styles.activeColumn : undefined}>Crossing on</th>
            <th scope="col" className={!enabled ? styles.activeColumn : undefined}>Crossing off</th>
          </tr></thead>
          <tbody>
            {route.vaults.map((v, i) => <tr key={v.name}>
              <th scope="row">{v.name} charge <small>test USDC</small></th>
              {[runs.enabled, runs.disabled].map((r, k) => <td key={k} title={r.vaults[i].chargedUsdc + " test USDC"}>{chargeDisplay(r.vaults[i].chargedUsdc)}</td>)}
            </tr>)}
            <tr><th scope="row">External inventory <small>WETH equivalent</small></th>
              <td>{runs.enabled.externalWeth}</td><td>{runs.disabled.externalWeth}</td></tr>
            <tr><th scope="row">EVM call gas <small>gas units</small></th>
              <td>{runs.enabled.callGas}</td><td>{runs.disabled.callGas}</td></tr>
          </tbody>
        </table>
        <p>Charges are rounded to the cent; the benchmark download keeps the exact amounts.</p>
        <p>Enabling crossing changes call gas by <strong>{runs.gasDelta}</strong> units.</p>
      </div>
    </section>

    <div className={styles.sourcesPanel}>
      <details className={styles.breakdown}>
        <summary>Token movements for each vault <span aria-hidden="true">+</span></summary>
        <div className={styles.vaults}>
          {[a, b].map(v => <section key={v.name}>
            <h3>{v.name}</h3>
            <dl>
              <div><dt>Sold to peer</dt><dd>{v.matchedSell} {v.sellAsset}</dd></div>
              <div><dt>Received from peer</dt><dd>{v.matchedBuy} {v.buyAsset}</dd></div>
              <div><dt>Sold to solver</dt><dd>{v.residualSell} {v.sellAsset}</dd></div>
              <div><dt>Received from solver</dt><dd>{v.residualBuy} {v.buyAsset}</dd></div>
            </dl>
          </section>)}
        </div>
      </details>
      <details className={styles.breakdown}>
        <summary>Benchmark source and limits <span aria-hidden="true">+</span></summary>
        <div className={styles.provenance}>
          <p>Ribbon widths follow each order’s value at the recorded price. Each pair of local benchmark runs uses the same opening state and signed objectives. Both orders settle in one batch, including when crossing is off. A separately timed quote for each vault would be needed to establish a net operator gain.</p>
          <p>Prices and solver terms are synthetic. Call gas measures clearinghouse execution and excludes transaction overhead and network fees.</p>
          <p>Run <code>{replay.runId}</code> · Scenario <code>{route.id}</code></p>
          <div><a href="/recordings/replay-benchmark" download>Download benchmark</a></div>
        </div>
      </details>
    </div>
  </>;
}
