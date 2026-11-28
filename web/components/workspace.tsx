"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type EIP1193Provider, formatEther, type Hash } from "viem";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { openSession, walletMessage, type WorkspaceSession } from "@/lib/client";
import { LPPanel } from "./lp-panel";
import { CuratorPanel } from "./curator-panel";
import { ActivityPanel } from "./activity-panel";
type Tx = { hash: Hash; state: string; fee?: string; block?: string; anchor: Hash };
const short = (s: string) => s.slice(0, 8) + "…" + s.slice(-6);
const roles = ["Liquidity provider", "Curator & solver", "Activity"] as const;
const injected = () => (window as Window & { ethereum?: EIP1193Provider }).ethereum;
export function Workspace({ configuration }: { configuration: WorkspaceDeployment | null }) {
  const [session, setSession] = useState<WorkspaceSession | null>(null), [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false),
    [selected, setSelected] = useState(0),
    [role, setRole] = useState<typeof roles[number]>(roles[0]);
  const [txs, setTxs] = useState<Tx[]>([]), version = useRef(0);
  const connect = useCallback(async (prompt = true) => {
    const active = ++version.current;
    setSession(null);
    setBusy(true);
    setMessage("");
    try {
      if (!configuration) throw Error("The deployment manifest could not be loaded.");
      const provider = injected();
      if (!provider) throw Error("Open this workspace in a browser with an Ethereum wallet.");
      const next = await openSession(provider, configuration, prompt, () => version.current === active);
      if (version.current === active) setSession(next);
    } catch (e) {
      if (version.current === active) setMessage(walletMessage(e));
    } finally {
      if (version.current === active) setBusy(false);
    }
  }, [configuration]);
  useEffect(() => {
    const p = injected();
    if (!p) return;
    const reconnect = () => {
      void connect(false);
    };
    const disconnect = () => {
      ++version.current;
      setBusy(false);
      setSession(null);
      setMessage("Wallet disconnected.");
    };
    p.on("accountsChanged", reconnect);
    p.on("chainChanged", reconnect);
    p.on("disconnect", disconnect);
    return () => {
      ++version.current;
      p.removeListener("accountsChanged", reconnect);
      p.removeListener("chainChanged", reconnect);
      p.removeListener("disconnect", disconnect);
    };
  }, [connect]);
  const submitted = useCallback((hash: Hash) => {
    if (!session) return;
    const anchor = session.deployment.blockHash;
    setTxs((rows) => [
      { hash, anchor, state: "Checking your transaction…" },
      ...rows.filter((r) => r.hash !== hash),
    ]);
    (async () => {
      const receipt = await session.client.waitForTransactionReceipt({ hash, timeout: 120000 });
      const canonical = await session.client.getBlock({ blockNumber: receipt.blockNumber });
      if (canonical.hash !== receipt.blockHash) {
        throw Error("Receipt changed. Check the indexed history.");
      }
      const fee = formatEther(receipt.gasUsed * receipt.effectiveGasPrice);
      return {
        state: receipt.status === "success" ? "Mined" : "Reverted",
        fee,
        block: String(receipt.blockNumber),
      };
    })().catch(() => ({ state: "Confirmation unavailable. Check the transaction hash." })).then((out) =>
      setTxs((rows) => rows.map((r) => r.hash === hash && r.anchor === anchor ? { ...r, ...out } : r))
    );
  }, [session]);
  const d = configuration?.manifest, vault = d?.vaults[selected];
  return (
    <>
      <a className="skip-link" href="#workspace">Skip to vault workspace</a>
      <header className="app-header">
        <div className="header-inner desk-header">
          <a href="/" className="wordmark">Vennor</a>
          <nav aria-label="Application">
            <a href="/">Recorded execution</a>
            <a aria-current="page" href="/workspace">Vault workspace</a>
          </nav>
        </div>
      </header>
      <main id="workspace" className="main-shell desk">
        <div className="desk-title">
          <div>
            <h1>Vault workspace</h1>
            <p>Manage liquidity and review instructions against your wallet’s network.</p>
          </div>
          <button className="wallet-button" disabled={busy || !d} onClick={() => connect()}>
            {busy ? "Verifying deployment…" : session ? short(session.account) : "Connect wallet"}
          </button>
        </div>
        {message && (
          <p role="status" className="desk-notice">
            {message} {message.startsWith("Switch to chain") && configuration && (
              <button
                onClick={async () => {
                  try {
                    await injected()?.request({
                      method: "wallet_switchEthereumChain",
                      params: [{ chainId: "0x" + configuration.manifest.chainId.toString(16) }],
                    });
                    await connect(false);
                  } catch (e) {
                    setMessage(walletMessage(e));
                  }
                }}
              >
                Switch network
              </button>
            )}
          </p>
        )}
        {!d || !configuration || !vault
          ? <p role="alert">Deployment unavailable. Check the configured manifest and reload.</p>
          : (
            <div className="desk-grid">
              <aside className="desk-sidebar">
                <h2>Vaults</h2>
                <div className="vault-options">
                  {d.vaults.map((v, i) => (
                    <button
                      key={v.vault}
                      aria-pressed={selected === i}
                      onClick={() => setSelected(i)}
                    >
                      <strong>Vault {i === 0 ? "A" : "B"}</strong>
                      <small>{short(v.vault)}</small>
                    </button>
                  ))}
                </div>
                <dl>
                  <dt>Environment</dt>
                  <dd>{configuration.environment}</dd>
                  <dt>Network</dt>
                  <dd>Chain {d.chainId}</dd>
                  <dt>Deployment</dt>
                  <dd>{session ? "Verified on wallet network" : "Awaiting wallet verification"}</dd>
                </dl>
                <details>
                  <summary>Deployment identity</summary>
                  <p>
                    Anchor <code>{d.blockHash}</code>
                  </p>
                  <p>
                    Build <code>{d.buildId}</code>
                  </p>
                  <p>
                    Source <code>{configuration.sourceRevision}</code>
                  </p>
                </details>
              </aside>
              <div className="desk-content">
                <div className="desk-vault">
                  <h2>Vault {selected === 0 ? "A" : "B"}</h2>
                  <p>Fixed cohort mandate</p>
                  <details>
                    <summary>Vault & curator addresses</summary>
                    <p>
                      Vault <code>{vault.vault}</code>
                    </p>
                    <p>
                      Curator <code>{vault.curator}</code>
                    </p>
                  </details>
                </div>
                <nav className="role-tabs" aria-label="Vault journeys">
                  {roles.map((r) => (
                    <button
                      key={r}
                      aria-pressed={role === r}
                      onClick={() => setRole(r)}
                    >
                      {r}
                    </button>
                  ))}
                </nav>
                {!session
                  ? (
                    <section className="journey-card">
                      <h2>{role}</h2>
                      <p>Connect a wallet to verify the deployment and read this vault’s current state.</p>
                    </section>
                  )
                  : (
                    <div key={session.account + session.deployment.verifiedBlockHash + vault.vault}>
                      {role === roles[0]
                        ? <LPPanel {...session} vault={vault.vault} onTransaction={submitted} />
                        : role === roles[1]
                        ? <CuratorPanel {...session} vault={vault.vault} onTransaction={submitted} />
                        : <ActivityPanel {...session} vault={vault.vault} />}
                    </div>
                  )}
                {txs.length > 0 && (
                  <section className="journey-card" aria-live="polite">
                    <h2>Submitted transactions</h2>
                    {txs.map((t) => (
                      <div key={t.hash}>
                        <strong>{t.state}</strong>
                        <p>
                          <code>{t.hash}</code>
                        </p>
                        {t.block && <p>Block {t.block} · Network fee {t.fee} ETH</p>}
                      </div>
                    ))}
                  </section>
                )}
              </div>
            </div>
          )}
      </main>
    </>
  );
}
