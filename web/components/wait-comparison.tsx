"use client";

import { useState } from "react";
import { compareWait, waitTerms } from "@/lib/wait-comparison";
import styles from "@/app/cover.module.css";

const usdc = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (cents: number) => usdc.format(cents / 100);

export function WaitComparison() {
  const [fill, setFill] = useState(75);
  const { immediateCents, publicCents, solverCents, waitCents, differenceCents } = compareWait(fill);
  const publicWeth = (fill / 100).toFixed(2);
  const solverWeth = (1 - fill / 100).toFixed(2);
  return <section className={styles.comparison} aria-labelledby="order-title">
    <div className={styles.orderHead}>
      <h2 id="order-title">Sell 1 WETH</h2>
      <span>Illustrative scenario</span>
    </div>
    <div className={styles.split} aria-hidden="true">
      <div style={{ width: fill + "%" }} />
    </div>
    <div className={styles.flowAmounts}>
      <p><i />Public fills <strong>{publicWeth} WETH</strong></p>
      <p><i />Solver remainder <strong>{solverWeth} WETH</strong></p>
    </div>
    <label className={styles.sliderLabel} htmlFor="public-fill">Share bought by public swaps <strong>{fill}%</strong></label>
    <input className={styles.fillSlider} id="public-fill" type="range" min="0" max="100" step="1"
      value={fill} aria-valuetext={fill + " percent of the order"} onChange={e => setFill(e.currentTarget.valueAsNumber)} />
    <dl className={styles.proceeds}>
      <div><dt>Sell now · net</dt><dd>{money(immediateCents)} <small>USDC</small></dd></div>
      <div><dt>Wait for buyers · net</dt><dd>{money(waitCents)} <small>USDC</small></dd></div>
    </dl>
    <p className={styles.difference} aria-live="polite" aria-atomic="true" data-loss={differenceCents < 0}>
      {differenceCents === 0 ? "Both routes return the same amount." :
        <>Waiting returns <strong>{money(Math.abs(differenceCents))} USDC {differenceCents > 0 ? "more" : "less"}.</strong></>}
    </p>
    <details className={styles.assumptions}>
      <summary>Prices and costs in this example</summary>
      <p>Assume today’s buyer offers {waitTerms.immediatePrice.toLocaleString("en-US")} USDC per WETH.
        During the wait, public swaps pay {waitTerms.publicPrice.toLocaleString("en-US")} and a solver buys any remainder
        at {waitTerms.solverPrice.toLocaleString("en-US")}. All three prices include execution fees.
        Estimated gas costs {waitTerms.immediateGas} USDC to sell now or {waitTerms.waitGas} USDC to wait and settle.
        Both totals deduct gas.</p>
      <p className={styles.calculation}>{money(publicCents)} from swaps + {money(solverCents)} from the solver
        − {waitTerms.waitGas.toFixed(2)} gas = {money(waitCents)} USDC.</p>
    </details>
  </section>;
}
