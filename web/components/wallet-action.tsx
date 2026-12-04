"use client";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useEffect, useId, useRef, useState } from "react";
import { fullAmount } from "@/lib/format";
import { Address } from "./address";
import type { WorkspaceWallet } from "./use-workspace-wallet";

function AccountDetails({ connection, close }: { connection: WorkspaceWallet; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const { address, connector, session } = connection;
  const [balance, setBalance] = useState<bigint>();
  const [error, setError] = useState(false), [revision, refresh] = useState(0);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  useEffect(() => {
    if (!session) return;
    let live = true;
    session.client.getBalance({address: session.account}).then(n => { if (live) { setBalance(n); setError(false); } },
      () => { if (live) setError(true); });
    return () => { live = false; };
  }, [session, revision]);
  if (!address) return null;
  return <dialog ref={dialog} aria-labelledby={title} className="account-dialog" onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div>
      <header><h2 id={title}>Wallet account</h2><button type="button" autoFocus onClick={close} aria-label="Close account details">Close</button></header>
      <p>{connector?.name}</p>
      <Address label="Account" value={address} short={false} />
      {session && <p>Gas balance · {error ? <>Unavailable <button type="button" onClick={() => refresh(n => n + 1)}>Retry balance</button></> :
        balance === undefined ? "Reading…" : fullAmount(balance, 18) + " ETH"}</p>}
      <button type="button" onClick={() => { close(); void connection.disconnect(); }}>Disconnect</button>
    </div>
  </dialog>;
}

/** The header owns the account; a disconnected task can launch the same connector modal locally. */
export function WalletAction({ connection, network, header = false, label = "Connect wallet" }: {
  connection: WorkspaceWallet; network: string; header?: boolean; label?: string;
}) {
  const {phase, address} = connection;
  const [accountOpen, setAccountOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function closeAccount() {
    setAccountOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  if (!header && address) return null;
  return <div className={"wallet-action" + (header ? " wallet-action-compact" : "")}>
    <ConnectButton.Custom>{({ mounted, account, openConnectModal }) => {
      if (address && header && phase === "wrong-chain") return <button type="button" className="wallet-button"
        disabled={connection.switching} onClick={() => void connection.switchNetwork()}>
        {connection.switching ? "Confirm network switch…" : "Switch to " + network}</button>;
      if (account && address && header) return <button ref={trigger} type="button" className="wallet-compact"
        aria-label={"Wallet account " + address} aria-haspopup="dialog" onClick={() => setAccountOpen(true)}>
        <span className="wallet-dot" aria-hidden="true" /><code>{address.slice(0,6)}…{address.slice(-4)}</code></button>;
      return <button ref={trigger} type="button" className="wallet-button" disabled={!mounted} aria-disabled={phase === "prompting" || !mounted} aria-haspopup="dialog" onClick={phase === "prompting" ? undefined : openConnectModal}>
        {phase === "prompting" ? "Connecting…" : label}</button>;
    }}</ConnectButton.Custom>
    {accountOpen && address && <AccountDetails key={address} connection={connection} close={closeAccount} />}
  </div>;
}

export function WalletNotice({ connection }: { connection: WorkspaceWallet }) {
  const {phase, error} = connection;
  if (phase === "prompting") return <p className="wallet-notice" role="status">Waiting for your wallet. <button type="button" onClick={() => void connection.disconnect()}>Cancel connection</button></p>;
  if (phase === "rpc-error" || phase === "mismatch") return <p className="wallet-notice" role="alert">
    {error} <button type="button" onClick={connection.retry}>Retry verification</button></p>;
  if (phase === "wrong-chain") return <p className="wallet-notice" role={error ? "alert" : "status"}>
    {error || "Switch your wallet to the workspace network to continue."} <button type="button" onClick={() => void connection.disconnect()}>Disconnect</button></p>;
  if (phase === "verifying") return <p className="wallet-notice" role="status">{error || "Verifying deployment…"}</p>;
  if (connection.notice) return <p className="wallet-notice" role="status">{connection.notice}</p>;
  return null;
}
