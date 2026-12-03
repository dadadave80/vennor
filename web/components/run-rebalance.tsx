"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { isHash, type Hash } from "viem";
import type { WorkspaceDeployment } from "@/lib/deployment";
import type { WorkspaceSession } from "@/lib/client";
import { addressUrl, txUrl } from "@/lib/chain";
import { friendlyError } from "@/lib/errors";
import { formatFee, fullAmount } from "@/lib/format";
import { readRunReceipt, submitRebalance, type RunDeployment } from "@/lib/workspace-run";
import { AppHeader } from "./app-header";
import { ExplorerContext } from "./address";
import { GasNotice } from "./gas-notice";
import { useWorkspaceWallet } from "./use-workspace-wallet";
import { WalletAction } from "./wallet-action";
import styles from "./run-rebalance.module.css";

type Result = NonNullable<ReturnType<typeof readRunReceipt>>;
type Stage = "ready" | "signing" | "pending" | "unknown" | "failed" | "confirmed";

function WalletRun({ session, deployment, publicNetwork }: { session: WorkspaceSession; deployment: RunDeployment; publicNetwork: boolean }) {
  const { account, client } = session;
  const key = ["vennor-workspace-run", session.deployment.chainId, deployment.runner, account].join("/").toLowerCase();
  const [hash, setHash] = useState<Hash>();
  const [stage, setStage] = useState<Stage>("ready");
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<Result>();
  const [attempt, setAttempt] = useState(0);
  const [restored, setRestored] = useState(false);
  const sending = useRef(false);
  const remember = (value: Hash) => {
    try { localStorage.setItem(key, value); } catch { /* The hash stays available on this page. */ }
  };
  useEffect(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved && isHash(saved)) { setHash(saved); setStage("pending"); }
    } catch { /* Wallets with storage disabled still work for the current visit. */ }
    setRestored(true);
  }, [key]);
  useEffect(() => {
    if (!hash) return;
    let active = true;
    (async () => {
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if ((await client.getBlock({ blockNumber: receipt.blockNumber })).hash !== receipt.blockHash) {
        throw Error("The chain changed while confirming. Check the receipt again.");
      }
      if (!active) return;
      const settled = readRunReceipt(receipt, account, deployment);
      if (receipt.transactionHash !== hash) {
        try { localStorage.setItem(key, receipt.transactionHash); } catch { /* Display the replacement below. */ }
        setHash(receipt.transactionHash);
      }
      if (!settled) {
        setStage("failed");
        setMessage(receipt.status === "reverted" ? "The transaction reverted. You can run a new rebalance." :
          "This transaction did not settle a workspace rebalance for your wallet. Check its receipt.");
        return;
      }
      setResult(settled); setStage("confirmed"); setMessage("");
    })().catch(() => {
      if (active) { setStage("unknown"); setMessage("Confirmation is still unavailable. Check this transaction again before submitting another."); }
    });
    return () => { active = false; };
  }, [hash, attempt, client, account, deployment, key]);

  async function run() {
    if (sending.current) return;
    sending.current = true;
    setStage("signing"); setMessage("");
    try {
      const submitted = await submitRebalance(session, deployment);
      remember(submitted);
      setResult(undefined); setHash(submitted); setStage("pending");
    } catch (error) {
      setStage(result ? "confirmed" : "ready");
      setMessage(friendlyError(error).message);
    } finally { sending.current = false; }
  }
  return <>
    <GasNotice client={client} account={account} />
    {stage === "unknown"
      ? <button className="primary-button" onClick={() => { setStage("pending"); setMessage(""); setAttempt(n => n + 1); }}>Check confirmation</button>
      : <button className="primary-button" onClick={run} disabled={!restored || stage === "signing" || stage === "pending"}>
        {stage === "signing" ? "Confirm in your wallet…" : stage === "pending" ? "Waiting for confirmation…" :
          result ? "Run another rebalance" : "Run rebalance"}
      </button>}
    <div role="status" aria-live="polite">{message}{stage === "pending" && "Transaction submitted. Waiting for the clearinghouse receipt."}</div>
    {hash && <section className={styles.receipt} aria-label="Your transaction">
      <h2>{stage === "confirmed" ? "Your rebalance receipt" : "Your transaction"}</h2>
      {result && <p>Vault A sold {fullAmount(result.matched0, 18)} {result.vaultASoldToken0 ? "VDB" : "VDA"} to Vault B and received {fullAmount(result.matched1, 18)} {result.vaultASoldToken0 ? "VDA" : "VDB"}.
        Both vaults settled in block {result.block.toLocaleString("en-US")}.</p>}
      <dl><dt>Submitted by</dt><dd>{account}</dd><dt>Transaction</dt><dd>{hash}</dd>
        {result && <><dt>Batch</dt><dd>{result.batchId}</dd><dt>Execution gas fee</dt><dd>{formatFee(result.fee)}</dd></>}
      </dl>
      {publicNetwork && <a href={txUrl(hash)} target="_blank" rel="noreferrer">View your transaction on Blockscout ↗</a>}
    </section>}
  </>;
}

export function RunRebalance({ configuration, deployment }: { configuration: WorkspaceDeployment | null; deployment: RunDeployment | null }) {
  const connection = useWorkspaceWallet(configuration);
  const network = "Unichain Sepolia";
  return <ExplorerContext.Provider value={configuration?.publicNetwork === true}>
    <a className="skip-link" href="#workspace-run">Skip to rebalance</a>
    <AppHeader current="/workspace" network={network} />
    <main className={"main-shell " + styles.page} id="workspace-run">
      <h1>Run a rebalance</h1>
      <p className={styles.intro}>Settle a trade between two Vennor vaults with your wallet. One testnet transaction gives you a receipt for both sides.</p>
      <section className={styles.order} aria-label="Rebalance order">
        <h2>Cross 0.1 VDA for 0.1 VDB</h2>
        <p>The workspace vaults supply both demo tokens at a fixed 1:1 test price. Your wallet pays the Unichain Sepolia gas fee.</p>
        {!configuration || !deployment ? <p role="alert">The workspace deployment is unavailable.</p> :
          <>
            <WalletAction connection={connection} network={network} revision={0} />
            {connection.session && <div inert={connection.inert} aria-busy={connection.inert}>
              <WalletRun key={connection.session.account + deployment.runner} session={connection.session}
                deployment={deployment} publicNetwork={configuration.publicNetwork} />
            </div>}
          </>}
      </section>
      <nav aria-label="More workspace tools" className={styles.links}>
        <Link href="/workspace?role=trader">Open vault tools</Link>
        <Link href="/workspace?view=compare">Compare selling now and waiting</Link>
        {configuration?.publicNetwork && deployment && <a href={addressUrl(deployment.clearinghouse)}>Workspace clearinghouse ↗</a>}
      </nav>
    </main>
  </ExplorerContext.Provider>;
}
