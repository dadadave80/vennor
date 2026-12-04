"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { isHash, type Hash } from "viem";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { addressUrl, txUrl } from "@/lib/chain";
import { friendlyError } from "@/lib/errors";
import { formatFee } from "@/lib/format";
import { readConfirmedRun, readRunPreview, StaleRunPreviewError, submitRebalance,
  type ConfirmedRun, type RunDeployment, type RunPreview } from "@/lib/workspace-run";
import { AppHeader } from "./app-header";
import { ExplorerContext } from "./address";
import { GasNotice } from "./gas-notice";
import { useWorkspaceWallet, type WorkspaceWallet } from "./use-workspace-wallet";
import { startVisibleInterval } from "./use-visible-interval";
import { VaultExchange } from "./vault-exchange";
import { WalletAction, WalletNotice } from "./wallet-action";
import { WorkspaceHistory } from "./workspace-history";
import styles from "./run-rebalance.module.css";

type Stage = "ready" | "signing" | "pending" | "unknown" | "failed" | "confirmed";

async function guestPreview(signal: AbortSignal): Promise<RunPreview> {
  const response = await fetch("/api/workspace-preview", { signal, cache: "no-store" });
  if (!response.ok) throw Error("Preview unavailable");
  return JSON.parse(await response.text(), (key, value) =>
    key === "block" || key === "epoch" || key === "amount" ? BigInt(value) : value);
}

function RebalanceOrder({ connection, deployment, publicNetwork, network }: {
  connection: WorkspaceWallet; deployment: RunDeployment; publicNetwork: boolean; network: string;
}) {
  const { session } = connection;
  const account = session?.account, client = session?.client;
  const key = session && ["vennor-workspace-run", session.deployment.chainId, deployment.runner, account].join("/").toLowerCase();
  const [hash, setHash] = useState<Hash>();
  const [stage, setStage] = useState<Stage>("ready");
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<ConfirmedRun>();
  const [preview, setPreview] = useState<RunPreview>();
  const [previewError, setPreviewError] = useState(false);
  const [revision, refresh] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [restored, setRestored] = useState(false);
  const sending = useRef(false);
  const showPreview = stage === "ready" || stage === "failed";

  useEffect(() => {
    if (key) {
      try {
        const saved = localStorage.getItem(key);
        if (saved && isHash(saved)) { setHash(saved); setStage("pending"); }
      } catch { /* Wallets with storage disabled can still sign. */ }
    }
    setRestored(true);
  }, [key]);

  useEffect(() => {
    if (!showPreview || !restored) return;
    const controller = new AbortController();
    let reading = false;
    async function read() {
      if (reading || sending.current) return;
      reading = true;
      try {
        const next = client ? await readRunPreview(client, deployment) : await guestPreview(controller.signal);
        if (!controller.signal.aborted && !sending.current) { setPreview(next); setPreviewError(false); }
      } catch {
        if (!controller.signal.aborted && !sending.current) { setPreview(undefined); setPreviewError(true); }
      } finally { reading = false; }
    }
    void read();
    const stop = startVisibleInterval(read, 30_000);
    return () => { controller.abort(); stop(); };
  }, [client, deployment, restored, revision, showPreview]);

  useEffect(() => {
    if (!hash || !client || !account || !key) return;
    let active = true;
    (async () => {
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      const settled = await readConfirmedRun(client, receipt, account, deployment);
      if (!active) return;
      if (receipt.transactionHash !== hash) {
        try { localStorage.setItem(key, receipt.transactionHash); } catch { /* Display the replacement below. */ }
        setHash(receipt.transactionHash);
      }
      if (!settled) {
        setResult(undefined); setStage("failed");
        setMessage(receipt.status === "reverted" ? "The transaction reverted. You can review a new rebalance." :
          "This receipt could not verify both vault fills for your wallet. You can inspect it on the explorer.");
        return;
      }
      setResult(settled); setStage("confirmed"); setMessage("");
    })().catch(() => {
      if (active) { setStage("unknown"); setMessage("Confirmation is unavailable. Check this transaction again."); }
    });
    return () => { active = false; };
  }, [hash, attempt, client, account, deployment, key]);

  async function run() {
    if (sending.current || !session || !key || !preview || connection.inert) return;
    sending.current = true;
    setStage("signing"); setMessage("");
    try {
      const submitted = await submitRebalance(session, deployment, preview.epoch);
      try { localStorage.setItem(key, submitted); } catch { /* The hash remains visible on this page. */ }
      setHash(submitted); setStage("pending");
    } catch (error) {
      setStage("ready");
      if (error instanceof StaleRunPreviewError) {
        setPreview(undefined); refresh(n => n + 1);
        setMessage("Another rebalance changed the vaults. Review the updated amounts before signing.");
      } else { setMessage(friendlyError(error).message); }
    } finally { sending.current = false; }
  }

  const pending = stage === "pending" || stage === "unknown";
  const reversed = result && preview && result.flow.vaultA.sends.symbol !== preview.flow.vaultA.sends.symbol;
  const note = result ? (reversed ? "The direction changed after preview. " : "") + "Both fills verified in block " + result.block.toLocaleString("en-US") + "." :
    pending ? "Waiting for both onchain fills from your transaction." :
    preview ? "From block " + preview.block.toLocaleString("en-US") + ". The direction can change if another rebalance settles first." :
    previewError ? "The live preview is unavailable." : "Reading the current exchange from the vaults…";
  return <section aria-label="Rebalance order">
    <div className={styles.order}>
      <div>
        <VaultExchange flow={result?.flow ?? preview?.flow} settled={!!result} pending={pending} note={note} />
        {showPreview && previewError && <button className={styles.retry} onClick={() => { setPreviewError(false); refresh(n => n + 1); }}>Retry preview</button>}
      </div>
      <aside className={styles.ticket} aria-label="Transaction details">
        <h2>Transaction details</h2>
        <dl className={styles.facts}><div><dt>Network</dt><dd>{network}</dd></div>
          <div><dt>Test rate</dt><dd>1 VDA = 1 VDB</dd></div></dl>
        <p>The vaults supply both tokens. Your wallet pays gas.</p>
        <WalletAction connection={connection} network={network} label="Connect to rebalance" />
        {session && <div className={styles.operation} inert={connection.inert} aria-busy={connection.inert}>
          <GasNotice client={session.client} account={session.account} />
          {stage === "confirmed" ? <button className="primary-button" onClick={() => {
            setHash(undefined); setResult(undefined); setPreview(undefined); setPreviewError(false); setStage("ready");
          }}>Preview next rebalance</button> :
          stage === "unknown" ? <button className="primary-button" onClick={() => { setStage("pending"); setMessage(""); setAttempt(n => n + 1); }}>Check confirmation</button> :
          <button className="primary-button" onClick={run} disabled={!restored || !preview || stage === "signing" || pending}>
            {stage === "signing" ? "Confirm in your wallet…" : pending ? "Waiting for confirmation…" : "Run rebalance"}
          </button>}
          <div role="status" aria-live="polite">{message || (stage === "pending" && "Transaction submitted. Waiting for the clearinghouse receipt.")}</div>
        </div>}
      </aside>
    </div>
    {hash && <section className={styles.receipt} aria-label="Your transaction">
      <header><h2>{result ? "Your rebalance receipt" : "Your transaction"}</h2>
        {publicNetwork && <a href={txUrl(hash)} target="_blank" rel="noreferrer">View your transaction on Blockscout ↗</a>}</header>
      <dl><div><dt>Submitted by</dt><dd>{account}</dd></div><div><dt>Transaction</dt><dd>{hash}</dd></div>
        {result && <><div><dt>Batch</dt><dd>{result.batchId}</dd></div><div><dt>Execution gas fee</dt><dd>{formatFee(result.fee)}</dd></div></>}
      </dl>
    </section>}
    {publicNetwork && session && !connection.inert && <WorkspaceHistory session={session} deployment={deployment} recent={result} />}
  </section>;
}

export function RunRebalance({ configuration, deployment }: { configuration: WorkspaceDeployment | null; deployment: RunDeployment | null }) {
  const connection = useWorkspaceWallet(configuration);
  const network = configuration?.publicNetwork ? "Unichain Sepolia" : configuration?.environment ?? "Configured network";
  return <ExplorerContext.Provider value={configuration?.publicNetwork === true}>
    <a className="skip-link" href="#workspace-run">Skip to rebalance</a>
    <AppHeader current="/workspace" action={<WalletAction header connection={connection} network={network} />} />
    <main className={"main-shell " + styles.page} id="workspace-run">
      <h1>Run a rebalance</h1>
      <p className={styles.intro}>These two demo vaults are separate from the workspace trading pair.</p>
      {configuration && <WalletNotice connection={connection} />}
      {configuration && deployment ? <RebalanceOrder key={[connection.session?.account, deployment.runner, configuration.manifest.chainId].join("/")}
        connection={connection} deployment={deployment} publicNetwork={configuration.publicNetwork} network={network} /> :
        <p role="alert">The workspace deployment is unavailable.</p>}
      <nav aria-label="More workspace tools" className={styles.links}>
        <Link href="/workspace?role=trader">Open vault tools</Link>
        <Link href="/workspace?view=compare">Compare selling now and waiting</Link>
        {configuration?.publicNetwork && deployment && <a href={addressUrl(deployment.clearinghouse)}>Demo clearinghouse ↗</a>}
      </nav>
    </main>
  </ExplorerContext.Provider>;
}
