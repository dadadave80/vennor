import type { Metadata } from "next";
import { AppHeader } from "@/components/app-header";
import { SiteFooter } from "@/components/site-footer";
import { workspaceDeployment } from "@/lib/deployment";
import { OrderReceipt } from "./receipt";
import styles from "./receipt.module.css";

export const metadata: Metadata = {
  title: "Rebalance receipt",
  description: "Trace a vault order through a public Uniswap swap and solver settlement on Unichain Sepolia.",
  alternates: { canonical: "/rebalance" },
};

export const dynamic = "force-dynamic";

export default async function RebalancePage() {
  const deployment = await workspaceDeployment().catch(() => null);
  return <>
    <a href="#receipt" className="skip-link">Skip to the rebalance receipt</a>
    <AppHeader />
    <main id="receipt" className={styles.page}>
      <p className={styles.network}>Unichain Sepolia · Public testnet</p>
      <h1>Rebalance receipt</h1>
      {deployment?.publicNetwork ? <OrderReceipt decimals={deployment.manifest.decimals} hook={deployment.manifest.hook} />
        : <p className={styles.intro}>Public receipts are unavailable in this workspace.</p>}
    </main>
    <SiteFooter />
  </>;
}
