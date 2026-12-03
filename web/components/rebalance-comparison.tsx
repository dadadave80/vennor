"use client";

import Link from "next/link";
import { useState } from "react";
import { formatAmount, formatBps } from "@/lib/format";
import { buyAsset, compareRebalance, orderAmount, publicPrice, recordedFillBps, sellAsset, solverPrice } from "@/lib/rebalance-comparison";
import styles from "./rebalance-comparison.module.css";

const sold = (value: bigint) => formatAmount(value, sellAsset.decimals);
const bought = (value: bigint) => formatAmount(value, buyAsset.decimals);

export function RebalanceComparison({ onTrade }: { onTrade?: () => void }) {
  const [share, setShare] = useState(recordedFillBps);
  const [price, setPrice] = useState("1.0004");
  const { publicSold, solverSold, waitProceeds, nowProceeds } = compareRebalance(share, price);
  const difference = nowProceeds === null ? null : waitProceeds - nowProceeds;
  const percent = formatBps(share);
  const recorded = share === recordedFillBps;
  return <section className={styles.comparison} aria-labelledby="comparison-title">
    <header className={styles.intro}>
      <h1 id="comparison-title">Sell now or wait for public swaps?</h1>
      <p>These figures come from one recorded Unichain Sepolia order placed, filled and settled by the operator’s own wallet.
        Vault A sold {sold(orderAmount)} {sellAsset.symbol}. Change the split to compare the proceeds.</p>
    </header>
    <div className={styles.order}>
      <div className={styles.ticket}><h2>{sold(orderAmount)} {sellAsset.symbol} to sell</h2><span>{recorded ? "Recorded split" : "Modeled split"}</span></div>
      <div className={styles.bar} aria-hidden="true"><i style={{ width: percent }} /></div>
      <dl className={styles.amounts}>
        <div><dt>Public swaps</dt><dd>{sold(publicSold)} <small>{sellAsset.symbol}</small></dd></div>
        <div><dt>Solver remainder</dt><dd>{sold(solverSold)} <small>{sellAsset.symbol}</small></dd></div>
      </dl>
      <div className={styles.controlLabel}><label htmlFor="comparison-fill">Share filled by public swaps</label><strong>{percent}</strong></div>
      <input id="comparison-fill" className={styles.slider} type="range" min="0" max="10000" step="1" value={share}
        aria-valuetext={percent + (recorded ? ", recorded fill" : "")} onChange={e => setShare(e.currentTarget.valueAsNumber)} />
      <div className={styles.assumption}>
        <div><label htmlFor="comparison-price">Assumed sell-now price</label><small>{buyAsset.symbol} per {sellAsset.symbol}</small></div>
        <input id="comparison-price" type="text" inputMode="decimal" value={price} autoComplete="off" maxLength={340}
          aria-invalid={nowProceeds === null} onChange={e => setPrice(e.target.value)} />
      </div>
      <dl className={styles.proceeds}>
        <div><dt>Sell now</dt><dd>{nowProceeds === null ? "—" : bought(nowProceeds)} <small>{buyAsset.symbol}</small></dd></div>
        <div><dt>Wait for swaps</dt><dd>{bought(waitProceeds)} <small>{buyAsset.symbol}</small></dd></div>
      </dl>
      <p className={styles.delta} role="status" aria-live="polite" data-loss={difference !== null && difference < 0n}>
        {difference === null ? "Enter a positive decimal price to compare proceeds." : difference === 0n ? "Both routes return the same amount before gas." :
          <>Waiting returns <strong>{bought(difference < 0n ? -difference : difference)} {buyAsset.symbol} {difference < 0n ? "less" : "more"}</strong> before gas.</>}
      </p>
      <div className={styles.notes}>
        <details><summary>How prices are calculated</summary>
          <p>The receipt implies {bought(publicPrice)} {buyAsset.symbol} per {sellAsset.symbol} for the public fill and {bought(solverPrice)} for the remainder.
            Moving the slider holds both rates fixed. The sell-now price is hypothetical. Both totals exclude network gas.</p>
        </details>
        <button type="button" onClick={() => setShare(recordedFillBps)} disabled={recorded}>Use recorded fill</button>
      </div>
    </div>
    <nav className={styles.actions} aria-label="Rebalance actions">
      <Link href="/workspace/rebalance" prefetch={false}>Inspect the testnet receipt <span aria-hidden="true">→</span></Link>
      <a href="#trade" onClick={onTrade}>Preview a live swap <span aria-hidden="true">↓</span></a>
    </nav>
  </section>;
}
