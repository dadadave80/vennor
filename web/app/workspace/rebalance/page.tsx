import type { Metadata } from "next";
import Link from "next/link";
import { AppHeader } from "@/components/app-header";
import { addressUrl, txUrl } from "@/lib/chain";
import { formatAmount, formatTimestamp, fullAmount } from "@/lib/format";
import archive from "../../../public/workspace/rebalance/receipt.json";
import styles from "./receipt.module.css";

export const metadata: Metadata = {
  title: "Rebalance receipt",
  description: "Trace one Vennor vault rebalance through three verified Unichain Sepolia transactions.",
  alternates: { canonical: "/workspace/rebalance" },
};

export default function WorkspaceReceiptPage() {
  const [open, fill, settle] = archive.transactions;
  const order = archive.signedOrder;
  const sold = archive.assets[order.sellToken0 ? 0 : 1]!;
  const bought = archive.assets[order.sellToken0 ? 1 : 0]!;
  const publicFill = archive.rows.find(row => row.event === "OrderFilled")!.args;
  const residual = archive.rows.find(row => row.event === "VaultSettled")!.args;
  const gross = BigInt(publicFill.bought!) + BigInt(residual.residualBuy!);
  const quantity = (atoms: string | bigint, asset: typeof sold, exact = false) =>
    `${(exact ? fullAmount : formatAmount)(BigInt(atoms), asset.decimals)} ${asset.symbol}`;
  const stages = [
    { title: "Order opened", description: `The curator offered ${quantity(order.sellAmount, sold)} for at least ${quantity(order.minBuyAmount, bought)}.`, tx: open! },
    { title: "Public swap", description: `The hook filled ${quantity(publicFill.sold!, sold)} of the order for ${quantity(publicFill.bought!, bought)}.`, tx: fill! },
    { title: "Solver settlement", description: `The solver bought the remaining ${quantity(residual.residualSell!, sold)} for ${quantity(residual.residualBuy!, bought)}.`, tx: settle! },
  ];
  return <>
    <a href="#receipt" className="skip-link">Skip to the receipt</a>
    <AppHeader current="/workspace" network="Unichain Sepolia" />
    <main id="receipt" className={styles.page}>
      <Link href="/workspace" className={styles.back}>← Workspace</Link>
      <p className={styles.network}>Unichain Sepolia · {formatTimestamp(settle!.timestamp)}</p>
      <h1>Rebalance receipt</h1>
      <p className={styles.intro}>Vault A sold <strong>{quantity(order.sellAmount, sold)}</strong> for <strong>{quantity(gross, bought)}</strong> across a public swap and a solver settlement.</p>
      <ol className={styles.legs}>
        {stages.map(({ title, description, tx }) => <li key={tx.hash}>
          <h2>{title}</h2><p>{description}</p>
          <a href={txUrl(tx.hash)} aria-label={`${title} transaction on Blockscout, block ${tx.blockNumber}`}>Block {tx.blockNumber.toLocaleString("en-US")} ↗</a>
        </li>)}
      </ol>
      <p className={styles.intro}>Gross proceeds exceeded the signed minimum by <strong>{quantity(gross - BigInt(order.minBuyAmount), bought)}</strong>. The solver fee was {quantity(residual.explicitFeeQuote!, archive.assets[1]!)}.</p>
      <details className={styles.detail}><summary>Exact amounts and contracts</summary>
        <p>Signed minimum · {quantity(order.minBuyAmount, bought, true)}</p>
        <p>Public fill · {quantity(publicFill.sold!, sold, true)} for {quantity(publicFill.bought!, bought, true)}</p>
        <p>Solver settlement · {quantity(residual.residualSell!, sold, true)} for {quantity(residual.residualBuy!, bought, true)}</p>
        <p>Gross proceeds · {quantity(gross, bought, true)}</p>
        <p>Flow ID · <code>{archive.flowId}</code></p>
        <p>Vault A · <a href={addressUrl(archive.vault)}>{archive.vault} ↗</a></p>
        <p>Hook · <a href={addressUrl(archive.hook)}>{archive.hook} ↗</a></p>
      </details>
      <p>One operator wallet opened this testnet order, submitted the public swap and settled the remainder.</p>
      <nav className={styles.links} aria-label="Receipt evidence"><a href="/workspace/rebalance/receipt.json" download>Download receipt JSON</a><Link href="/workspace?role=activity">View current pair activity →</Link></nav>
    </main>
  </>;
}
