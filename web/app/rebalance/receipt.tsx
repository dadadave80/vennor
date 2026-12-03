"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePair } from "@/components/pair-store";
import { startVisibleInterval } from "@/components/use-visible-interval";
import { addressUrl, txUrl } from "@/lib/chain";
import { formatAmount, fullAmount } from "@/lib/format";
import { tokenLabel } from "@/lib/labels";
import type { ActivityRow, PairActivity } from "@/lib/pair-activity";
import { rebalanceReceipt, type RebalanceReceipt } from "@/lib/rebalance-receipt";
import styles from "./receipt.module.css";

type Props = { decimals: readonly number[]; hook: string };

function ReceiptLink({ row }: { row: ActivityRow }) {
  return <a href={txUrl(row.txHash)} title={row.txHash}>Block {row.blockNumber.toLocaleString("en-US")} ↗</a>;
}

export function OrderReceipt({ decimals, hook }: Props) {
  const { snapshot } = usePair("trading");
  const pair = snapshot?.publicNetwork && snapshot.hook.toLowerCase() === hook.toLowerCase() ? snapshot : null;
  const symbols = pair?.symbols ?? [];
  const [order, setOrder] = useState<RebalanceReceipt | null>(null);
  const [latest, setLatest] = useState<ActivityRow | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "mismatch">("loading");
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let done = false;
    async function refresh() {
      if (busy || done) return;
      busy = true;
      try {
        const response = await fetch("/api/pair-activity", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw Error();
        const feed: PairActivity & { publicNetwork: boolean; hook: string } = await response.json();
        if (!feed.publicNetwork || feed.hook.toLowerCase() !== hook.toLowerCase()) {
          setOrder(null);
          setLatest(null);
          setStatus("mismatch");
          return;
        }
        const receipt = rebalanceReceipt(feed.rows);
        setOrder(receipt);
        done = Boolean(receipt?.settlement);
        setLatest(feed.rows[0] ?? null);
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("unavailable");
      } finally { busy = false; }
    }
    void refresh();
    const stop = startVisibleInterval(refresh, 30_000);
    return () => { stop(); controller.abort(); };
  }, [hook]);
  const sell = order?.opened.args.sellToken0 === true ? 0 : 1;
  const buy = sell === 0 ? 1 : 0;
  const quantity = (atoms: unknown, side: 0 | 1) => `${formatAmount(BigInt(String(atoms)), decimals[side]!)} ${tokenLabel(symbols, side)}`;
  const amount = order ? BigInt(String(order.opened.args.amount)) : 0n;
  const remaining = amount - (order?.publicSold ?? 0n);
  const pending = status === "ready" ? "Pending" : status === "loading" ? "Checking…" : "Status unavailable";
  const message = {
    loading: "Reading the public pair’s events…",
    ready: "Waiting for a rebalance with a public fill and a solver settlement.",
    mismatch: "The activity feed does not match this public deployment.",
    unavailable: "The public history is temporarily unavailable. Check the hook on Blockscout or return shortly.",
  }[status];
  return <>
    {(!order || status !== "ready") && <p role="status" className={styles.intro}>{message}</p>}
    {order && <p className={styles.intro}>The vault offered <strong>{quantity(amount, sell)}</strong>. Public swaps bought <strong>{quantity(order.publicSold, sell)}</strong>. {order.settlement
      ? <>The solver took the remaining <strong>{quantity(remaining, sell)}</strong>.</>
      : <><strong>{quantity(remaining, sell)}</strong> remains on the order.</>}</p>}
    <ol className={styles.legs}>
      <li><h2>Order opened</h2>{order ? <><p>{quantity(amount, sell)} offered for {tokenLabel(symbols, buy)}.</p><ReceiptLink row={order.opened} /></> : <p>{pending}</p>}</li>
      <li><h2>Public swaps</h2>{order?.fills.length ? <><p>{quantity(order.publicSold, sell)} bought for {quantity(order.publicBought, buy)}.</p>
        {order.fills.map(row => <ReceiptLink key={row.txHash + row.logIndex} row={row} />)}</> : <p>{pending}</p>}</li>
      <li><h2>Solver remainder</h2>{order?.settlement ? <><p>{quantity(remaining, sell)} bought for {quantity(order.settlement.args.residualBuy, buy)}.</p><ReceiptLink row={order.settlement} /></> : <p>{pending}</p>}</li>
    </ol>
    {order?.settlement && <p className={styles.intro}>Gross proceeds <strong>{quantity(order.publicBought + BigInt(String(order.settlement.args.residualBuy)), buy)}</strong>. Solver fee {quantity(order.settlement.args.explicitFeeQuote, 1)}.</p>}
    {order ? <details className={styles.detail}><summary>Order details</summary>
      <p>Flow ID <code>{order.opened.args.flowId}</code></p>
      <p>Vault <a href={addressUrl(order.opened.vault!)}>{order.opened.vault} ↗</a></p>
      <p>Original order {fullAmount(amount, decimals[sell]!)} {tokenLabel(symbols, sell)}</p>
    </details> : latest && <p className={styles.detail}>Latest indexed event · <strong>{latest.event}</strong> · <ReceiptLink row={latest} /></p>}
    {!order && pair?.vaults.some(vault => vault.phase === "Setup") && <p>The pair is in setup. <Link href="/workspace?role=curator">Open the curator workspace →</Link></p>}
    <nav className={styles.links} aria-label="Rebalance evidence"><a href={addressUrl(hook)}>Inspect the hook on Blockscout ↗</a><Link href="/workspace?role=activity">View pair activity →</Link></nav>
  </>;
}
