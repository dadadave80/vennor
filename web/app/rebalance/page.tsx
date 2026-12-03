import type { Metadata } from "next";
import Link from "next/link";
import { SiteFooter } from "@/components/site-footer";
import { AppHeader } from "@/components/app-header";
import { addressUrl, txUrl } from "@/lib/chain";
import { formatAmount, formatTimestamp, fullAmount } from "@/lib/format";
import type { ActivityRow } from "@/lib/pair-activity";
import { rebalanceReceipt } from "@/lib/rebalance-receipt";
import archive from "../../public/recordings/sepolia-rebalance.json";
import styles from "./receipt.module.css";

export const metadata: Metadata = {
  title: "Rebalance receipt",
  description: "Trace a mined Unichain Sepolia vault rebalance through a public Uniswap swap and solver settlement.",
  alternates: { canonical: "/rebalance" },
};

function ReceiptLink({ row }: { row: ActivityRow }) {
  return <a href={txUrl(row.txHash)} title={row.txHash}>Block {row.blockNumber.toLocaleString("en-US")} ↗</a>;
}

export default function RebalancePage() {
  const order = rebalanceReceipt(archive.rows as unknown as ActivityRow[]);
  if (!order?.settlement) throw new Error("Archived receipt does not reconcile");
  const soldToken = archive.assets[order.opened.args.sellToken0 ? 0 : 1]!;
  const boughtToken = archive.assets[order.opened.args.sellToken0 ? 1 : 0]!;
  const quantity = (atoms: string | boolean | bigint, asset: typeof soldToken, exact = false) =>
    `${(exact ? fullAmount : formatAmount)(BigInt(String(atoms)), asset.decimals)} ${asset.symbol}`;
  const settlement = order.settlement.args;
  const gross = order.publicBought + BigInt(String(settlement.residualBuy));
  return <>
    <a href="#receipt" className="skip-link">Skip to the rebalance receipt</a>
    <AppHeader network="Unichain Sepolia" />
    <main id="receipt" className={styles.page}>
      <p className={styles.network}>Unichain Sepolia · {formatTimestamp(archive.transactions.at(-1)!.timestamp)}</p>
      <h1>Rebalance receipt</h1>
      <p className={styles.intro}>The vault offered <strong>{quantity(order.opened.args.amount!, soldToken)}</strong>. Public swaps bought <strong>{quantity(order.publicSold, soldToken)}</strong>. The solver bought the remaining <strong>{quantity(settlement.residualSell!, soldToken)}</strong>.</p>
      <ol className={styles.legs}>
        <li><h2>Order opened</h2><p>{quantity(order.opened.args.amount!, soldToken)} offered. The curator signed for at least {quantity(archive.signedOrder.minBuyAmount, boughtToken, true)}.</p><ReceiptLink row={order.opened} /></li>
        <li><h2>Public swaps</h2><p>{quantity(order.publicSold, soldToken)} bought for {quantity(order.publicBought, boughtToken)}.</p>{order.fills.map(row => <ReceiptLink key={row.txHash + row.logIndex} row={row} />)}</li>
        <li><h2>Solver remainder</h2><p>{quantity(settlement.residualSell!, soldToken)} bought for {quantity(settlement.residualBuy!, boughtToken)}.</p><ReceiptLink row={order.settlement} /></li>
      </ol>
      <p className={styles.intro}>Gross proceeds <strong>{quantity(gross, boughtToken)}</strong>. {quantity(gross - BigInt(archive.signedOrder.minBuyAmount), boughtToken)} above the signed minimum. Solver fee {quantity(settlement.explicitFeeQuote!, archive.assets[1]!)}.</p>
      <details className={styles.detail}><summary>Order details and exact amounts</summary>
        <p>Flow ID <code>{archive.flowId}</code></p>
        <p>Vault <a href={addressUrl(archive.vault)}>{archive.vault} ↗</a></p>
        <p>Public fills {quantity(order.publicSold, soldToken, true)} for {quantity(order.publicBought, boughtToken, true)}.</p>
        <p>Solver settlement {quantity(settlement.residualSell!, soldToken, true)} for {quantity(settlement.residualBuy!, boughtToken, true)}.</p>
        <p>Gross proceeds {quantity(gross, boughtToken, true)}.</p>
      </details>
      <p>{new Set(archive.transactions.map(tx => tx.from.toLowerCase())).size === 1
        ? "One operator wallet opened this testnet order, submitted the public swap and settled the remainder."
        : "Recorded with test tokens on Unichain Sepolia."}</p>
      <nav className={styles.links} aria-label="Rebalance evidence"><a href="/recordings/sepolia-rebalance.json" download>Download receipt JSON</a><a href={addressUrl(archive.hook)}>Inspect this hook on Blockscout ↗</a><Link href="/workspace?role=activity">Open the current workspace →</Link></nav>
    </main>
    <SiteFooter archivedHook={archive.hook} />
  </>;
}
