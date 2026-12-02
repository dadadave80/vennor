"use client";
import Link from "next/link";
import { useCallback, useState } from "react";
import { formatEther, type Hash } from "viem";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { referenceLabel } from "@/lib/client";
import { workspaceRoles, type WorkspaceRole } from "@/lib/workspace-roles";
import { LPPanel } from "./lp-panel";
import { CuratorPanel } from "./curator-panel";
import { TraderPanel } from "./trader-panel";
import { ActivityPanel } from "./activity-panel";
import { PublicActivity } from "./public-activity";
import { PairObserver } from "./pair-observer";
import { AppHeader } from "./app-header";
import { useWorkspaceWallet } from "./use-workspace-wallet";
import styles from "./workspace.module.css";

type Tx = { hash: Hash; state: string; fee?: string; block?: string; anchor: Hash; account: string };
const short = (value: string) => value.slice(0, 8) + "…" + value.slice(-6);
const roleKeys = Object.keys(workspaceRoles) as WorkspaceRole[];

export function Workspace({ configuration, initialRole = "lp", initialVault = 0 }: {
  configuration: WorkspaceDeployment | null; initialRole?: WorkspaceRole; initialVault?: 0 | 1;
}) {
  const connection = useWorkspaceWallet(configuration);
  const { session } = connection;
  const [selected, setSelected] = useState<number>(initialVault);
  const [role, setRole] = useState<WorkspaceRole>(initialRole);
  const [txs, setTxs] = useState<Tx[]>([]);
  const [pairRevision, setPairRevision] = useState(0);
  const submitted = useCallback((hash: Hash) => {
    if (!session) return;
    const { client, account, deployment } = session;
    const anchor = deployment.blockHash;
    setTxs(rows => [{ hash, anchor, account, state: "Awaiting confirmation" }, ...rows.filter(row => row.hash !== hash)]);
    const update = (patch: Partial<Tx>) => setTxs(rows => rows.map(row =>
      row.hash === hash && row.anchor === anchor && row.account === account ? { ...row, ...patch } : row));
    (async () => {
      let reason: string | undefined;
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000,
        onReplaced: event => { reason = event.reason; },
      });
      if ((await client.getBlock({ blockNumber: receipt.blockNumber })).hash !== receipt.blockHash) {
        throw Error("The chain changed before confirmation.");
      }
      if (receipt.status === "success") setPairRevision(value => value + 1);
      return { hash: receipt.transactionHash, state: reason === "cancelled" ? "Cancelled in wallet" :
        reason === "replaced" ? "Replaced in wallet" : receipt.status === "success" ? "Mined" : "Reverted",
        fee: formatEther(receipt.gasUsed * receipt.effectiveGasPrice), block: String(receipt.blockNumber) };
    })().then(update, () => update({ state: "Confirmation unavailable. Check the transaction hash." }));
  }, [session]);
  const d = configuration?.manifest, vault = d?.vaults[selected];
  const publicPair = configuration?.publicNetwork === true;
  const network = publicPair ? "Unichain Sepolia" : configuration?.environment ?? "Configured network";
  const info = workspaceRoles[role];
  const receipts = txs.filter(t => t.anchor === d?.blockHash && t.account === session?.account);

  return <>
    <a className="skip-link" href="#workspace">Skip to vault workspace</a>
    <AppHeader current="/workspace" />
    <main id="workspace" className={"main-shell desk " + styles.workspace}>
      <header className={styles.intro}>
        <div><p className={styles.network}>{network} {d && <span> / {d.chainId}</span>}</p>
          <h1>Vault workspace</h1>
          <p className={styles.deck}>Two vaults share a pool. Choose a role to see what your wallet can do.</p>
        </div>
        <div className={styles.connect}>
          {!session ? <button type="button" className="wallet-button" disabled={connection.busy || !d} aria-expanded={!connection.wrongNetwork && connection.wallets.length > 1 ? connection.choose : undefined} onClick={connection.wrongNetwork ? connection.switchNetwork : connection.connect}>
            {connection.busy ? "Verifying wallet…" : connection.wrongNetwork ? "Switch network" : "Connect wallet"}
          </button> : <><span title={session.account}>{short(session.account)}</span><button onClick={connection.disconnect}>Disconnect</button></>}
          {connection.choose && <div className={styles.choices} aria-label="Choose a wallet">
            {connection.wallets.map(wallet => <button key={wallet.id} onClick={() => connection.open(wallet, true)}>{wallet.name}</button>)}
          </div>}
        </div>
      </header>
      {connection.message && <div role="status" className="desk-notice">{connection.message}</div>}
      {!d || !configuration || !vault ? <p role="alert">Deployment unavailable. Check the configured manifest and reload.</p> : <>
        <PairObserver key={pairRevision} />
        <div className="desk-grid">
          <aside className="desk-sidebar">
            <h2>Select a vault</h2>
            <div className="vault-options">
              {d.vaults.map((v, i) => <button key={v.vault} aria-pressed={selected === i} onClick={() => setSelected(i)}>
                <strong>Vault {i === 0 ? "A" : "B"}</strong><small>{short(v.vault)}</small>
              </button>)}
            </div>
            <dl><dt>Price reference</dt><dd>{referenceLabel(d)}</dd>
              <dt>Wallet</dt><dd>{session ? "Verified on wallet network" : "Disconnected"}</dd></dl>
            <details><summary>Deployment identity</summary>
              <p>Anchor <code>{d.blockHash}</code></p><p>Build <code>{d.buildId}</code></p>
              <p>Source <code>{configuration.sourceRevision}</code></p>
            </details>
            <Link href="/replay/flow" className={styles.asideLink}>Watch the recorded rebalance <span aria-hidden="true">→</span></Link>
          </aside>
          <div className="desk-content">
            <div className={styles.vaultLine}><strong>Vault {selected === 0 ? "A" : "B"}</strong>
              <details><summary>Contract addresses</summary>
                <p>Vault <code>{vault.vault}</code></p><p>Curator <code>{vault.curator}</code></p>
              </details>
            </div>
            <nav className={"role-tabs " + styles.roleTabs} aria-label="Vault journeys">
              {roleKeys.map(key => <button key={key} aria-pressed={role === key} onClick={() => setRole(key)}>{workspaceRoles[key].name}</button>)}
            </nav>
            {!session ? <section className={styles.rolePreview}>
              <h2 id={role === "solver" ? "external-solvers" : undefined}>{info.title}</h2><p>{info.detail}</p>
              {(role === "curator" || role === "solver") && <Link href="/replay/solver">Watch the two-solver rehearsal →</Link>}
              {role === "solver" && <p><a href="/solver-integration.md">Connect your quoting service</a></p>}
              {role === "activity" && publicPair ? <a href={"https://sepolia.uniscan.xyz/address/" + vault.vault}>View this vault on Uniscan ↗</a> :
                <p className={styles.disconnected}>Connect a wallet to check its permissions for this vault.</p>}
            </section> : <div key={[session.account, session.deployment.verifiedBlockHash, vault.vault, role].join("/")}>
              {role === "lp" && <LPPanel {...session} vault={vault.vault} onTransaction={submitted} />}
              {(role === "curator" || role === "solver") && <CuratorPanel {...session} role={role} vault={vault.vault} onTransaction={submitted} />}
              {role === "trader" && <TraderPanel {...session} vault={vault.vault} onTransaction={submitted} />}
              {role === "activity" && (publicPair ? <PublicActivity {...session} vault={vault.vault} /> : <ActivityPanel {...session} vault={vault.vault} />)}
            </div>}
            {receipts.length > 0 && <section className="journey-card" aria-live="polite">
              <h2>Your transactions</h2>{receipts.map(t => <div key={t.hash}>
                <strong>{t.state}</strong>
                <p>{publicPair ? <a href={"https://sepolia.uniscan.xyz/tx/" + t.hash}><code>{t.hash}</code> ↗</a> : <code>{t.hash}</code>}</p>
                {t.block && <p>Block {t.block} · Execution gas {t.fee} ETH</p>}
              </div>)}
            </section>}
          </div>
        </div>
      </>}
    </main>
  </>;
}
