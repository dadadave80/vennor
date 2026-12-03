"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { gasFunding } from "../lib/chain";
import { fullAmount } from "../lib/format";
import { actionLabel, walletDeepLinks } from "../lib/wallet-session";
import { Address } from "./address";
import { GasNotice } from "./gas-notice";
import type { WorkspaceWallet } from "./use-workspace-wallet";

const installLinks = [
  { name: "MetaMask", url: "https://metamask.io/download/" },
  { name: "Coinbase Wallet", url: "https://www.coinbase.com/wallet/downloads" },
  { name: "Rainbow", url: "https://rainbow.me/download" },
];

/** Rounds down to 4 significant digits. */
function eth(wei: bigint) {
  const digits = wei.toString();
  const cut = Math.max(digits.length - 4, 0);
  return fullAmount(BigInt(digits.slice(0, digits.length - cut)) * 10n ** BigInt(cut), 18) + " ETH";
}

export function WalletAction({ connection, network, revision = 0, compact = false }: {
  connection: WorkspaceWallet;
  network: string;
  /** The header's version: the button and wallet picker only; messages stay with the panel's copy. */
  compact?: boolean;
  /** Bump after each confirmed transaction to re-read the ETH balance. */
  revision?: number;
}) {
  const { phase, wallets, wallet, session, error, notice } = connection;
  const [choosing, setChoosing] = useState(false);
  const [help, setHelp] = useState(false);
  const [slow, setSlow] = useState(false);
  const [gas, setGas] = useState(false);
  const [held, setHeld] = useState<{ account: string; wei: bigint }>();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const ready = phase === "ready" && session !== null;

  useEffect(() => {
    if (phase !== "prompting") return;
    const timer = setTimeout(() => setSlow(true), 5000);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [phase]);

  useEffect(() => {
    if (!choosing) return;
    first.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setChoosing(false);
      button.current?.focus();
    };
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setChoosing(false); };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", outside);
    };
  }, [choosing]);

  const client = ready ? session.client : null, account = ready ? session.account : null;
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  const read = useCallback(async () => {
    if (!client || !account) return;
    clearTimeout(retry.current);
    try { setHeld({ account, wei: await client.getBalance({ address: account }) }); }
    // A busy RPC must not leave the balance blank: try again shortly.
    catch { retry.current = setTimeout(() => void read(), 5000); }
  }, [client, account]);
  useEffect(() => {
    void read();
    window.addEventListener("focus", read);
    return () => { window.removeEventListener("focus", read); clearTimeout(retry.current); };
  }, [read, revision]);

  if (ready) {
    const balance = held?.account === session.account ? held.wei : undefined;
    const low = balance !== undefined && balance < gasFunding.minWei;
    if (compact) {
      return (
        <span className="wallet-compact" title={(wallet?.name ?? "Wallet") + " · " + network}>
          <span className="wallet-dot" aria-hidden="true" />
          <span className="sr-only">Connected: </span>
          <code>{session.account.slice(0, 6) + "…" + session.account.slice(-4)}</code>
        </span>
      );
    }
    /** The role panel already shows the gas notice; open a copy here only when the panel has none. */
    const showGas = () => {
      const notice = document.querySelector<HTMLElement>("[data-role-panel] .gas-notice");
      if (!notice) return setGas((v) => !v);
      notice.scrollIntoView({ behavior: "smooth", block: "center" });
      notice.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    };
    return (
      <div className="wallet-action" ref={root}>
        <div className="wallet-chip">
          <span className="wallet-where">
            {wallet && <span>{wallet.name}</span>}
            <span>{network}</span>
          </span>
          <span className="wallet-who">
            <Address value={session.account} label="Account" />
            {balance !== undefined && (low ? (
              <button type="button" className="wallet-low-gas" aria-expanded={gas} aria-controls={panel} onClick={showGas}>
                Low gas · {eth(balance)}
              </button>
            ) : <span className="wallet-balance">{eth(balance)}</span>)}
            <button type="button" onClick={connection.disconnect}>Disconnect</button>
          </span>
        </div>
        {low && gas && <div id={panel} className="wallet-gas"><GasNotice account={session.account} client={session.client} force /></div>}
        {notice && <p className="wallet-notice" role="status">{notice}</p>}
      </div>
    );
  }

  const multiple = wallets.length > 1 && (phase === "disconnected" || phase === "no-wallet");
  const none = wallets.length === 0 && (phase === "disconnected" || phase === "no-wallet");
  const act = () => {
    if (phase === "wrong-chain") return void connection.switchNetwork();
    if (phase === "rpc-error" || phase === "mismatch") return void connection.retry();
    if (wallets.length === 1) return void connection.connect(wallets[0]);
    if (wallets.length > 1) return setChoosing((v) => !v);
    if (compact) {
      const target = document.querySelector<HTMLButtonElement>("[data-role-panel] .wallet-button");
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
      if (target && target.getAttribute("aria-expanded") !== "true") target.click();
      target?.focus({ preventScroll: true });
      return;
    }
    setHelp((v) => !v);
  };
  const mobile = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  // A failed verification keeps the wallet connected: say whose wallet it is next to Retry.
  const pending = phase !== "disconnected" && phase !== "no-wallet" ? connection.account : undefined;
  return (
    <div className={"wallet-action" + (compact ? " wallet-action-compact" : "")} ref={root}>
      {pending && compact && (
        <span className="wallet-compact" title={(wallet?.name ?? "Wallet") + " · not verified yet"}>
          <span className="sr-only">Connected: </span>
          <code>{pending.slice(0, 6) + "…" + pending.slice(-4)}</code>
        </span>
      )}
      {pending && !compact && <p className="wallet-held">{wallet?.name ?? "Wallet"} connected: <Address value={pending} label="Account" /></p>}
      <button
        ref={button}
        type="button"
        className="wallet-button"
        disabled={!connection.available || phase === "prompting" || phase === "verifying"}
        aria-haspopup={multiple ? "dialog" : undefined}
        aria-expanded={multiple ? choosing : none && !compact ? help : undefined}
        aria-controls={none && help && !compact ? panel : undefined}
        onClick={act}
        title={compact && phase === "wrong-chain" ? actionLabel(phase, network) : undefined}
        aria-label={compact && phase === "wrong-chain" ? actionLabel(phase, network) : undefined}
      >
        {compact && phase === "wrong-chain" ? "Switch network" : actionLabel(phase, network)}
      </button>
      {phase === "prompting" && slow && <button type="button" onClick={connection.cancel}>Cancel</button>}
      {multiple && choosing && (
        <div className="wallet-choices" role="dialog" aria-label="Choose a wallet">
          {wallets.map((w, i) => (
            <button key={w.id} ref={i === 0 ? first : undefined} type="button" onClick={() => { setChoosing(false); void connection.connect(w); }}>
              {w.name}
            </button>
          ))}
        </div>
      )}
      {none && help && !compact && (
        <div className="wallet-help" id={panel}>
          {mobile
            ? <>
              <p>No wallet found in this browser. Open this page in your wallet app:</p>
              <div className="wallet-open-in">
                {walletDeepLinks(window.location.href).map((l) => <a key={l.name} className="primary-button" href={l.url}>Open in {l.name}</a>)}
              </div>
              <p>Don’t have one? Install {installLinks.map((l, i) => <span key={l.url}>{i > 0 && (i === installLinks.length - 1 ? " or " : ", ")}<a href={l.url} target="_blank" rel="noopener noreferrer">{l.name} ↗</a></span>)}.</p>
            </>
            : <>
              <p>No browser wallet found. Install one, then reload this page.</p>
              <p>{installLinks.map((l, i) => <span key={l.url}>{i > 0 && " · "}<a href={l.url} target="_blank" rel="noopener noreferrer">{l.name} ↗</a></span>)}</p>
            </>}
        </div>
      )}
      {!compact && error && !(phase === "wrong-chain" && error.startsWith("Switch your wallet to ")) && <p className="wallet-error" role="alert">{error}</p>}
      {!compact && notice && <p className="wallet-notice" role="status">{notice}</p>}
    </div>
  );
}
