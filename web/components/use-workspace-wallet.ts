"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { openSession, walletMessage, type WorkspaceSession } from "@/lib/client";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { discoverWallets, switchWalletNetwork, type WalletChoice } from "@/lib/wallets";

export function useWorkspaceWallet(config: WorkspaceDeployment | null) {
  const [wallets, setWallets] = useState<WalletChoice[]>([]);
  const [choice, setChoice] = useState<WalletChoice | null>(null);
  const [session, setSession] = useState<WorkspaceSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [choose, setChoose] = useState(false);
  const [wrongNetwork, setWrongNetwork] = useState(false);
  const generation = useRef(0);
  useEffect(() => discoverWallets(window, setWallets), []);

  const disconnect = useCallback(() => {
    ++generation.current;
    setSession(null);
    setChoice(null);
    setChoose(false);
    setBusy(false);
    setWrongNetwork(false);
    setMessage("");
  }, []);

  const open = useCallback(async (wallet: WalletChoice, prompt: boolean, switching = false) => {
    const id = ++generation.current;
    setChoice(wallet);
    setSession(null);
    setChoose(false);
    setBusy(true);
    setWrongNetwork(false);
    setMessage("");
    try {
      if (!config) throw Error("The deployment is unavailable.");
      if (switching) await switchWalletNetwork(wallet.provider, config.manifest.chainId, config.publicNetwork);
      if (generation.current !== id) return;
      const next = await openSession(wallet.provider, config, prompt, () => generation.current === id);
      if (id === generation.current) setSession(next);
    } catch (e) {
      if (id !== generation.current) return;
      const msg = walletMessage(e);
      const fork = config?.manifest.chainId === 1301 && !config.publicNetwork;
      const mismatch = msg.startsWith("Switch to chain");
      setWrongNetwork(mismatch && !fork);
      if (fork && (mismatch || msg.startsWith("Deployment verification failed"))) {
        setMessage("Select the rehearsal’s loopback RPC in your wallet, then connect again. This fork also uses chain 1301.");
      } else {
        setMessage(mismatch && config?.publicNetwork ? "Switch your wallet to Unichain Sepolia to use this deployment." : msg);
      }
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }, [config]);

  useEffect(() => {
    if (!choice) return;
    const refresh = () => { void open(choice, false); };
    const lost = () => { disconnect(); setMessage("Wallet disconnected."); };
    const provider = choice.provider;
    provider.on("accountsChanged", refresh);
    provider.on("chainChanged", refresh);
    provider.on("disconnect", lost);
    return () => {
      provider.removeListener("accountsChanged", refresh);
      provider.removeListener("chainChanged", refresh);
      provider.removeListener("disconnect", lost);
    };
  }, [choice, disconnect, open]);
  useEffect(() => () => { ++generation.current; }, []);

  function connect() {
    if (wallets.length === 1) void open(wallets[0], true);
    else if (wallets.length > 1) setChoose(v => !v);
    else setMessage("Open this page in your wallet’s browser or enable a browser wallet extension. You can explore the vaults below.");
  }
  return { wallets, session, message, wrongNetwork, busy, choose, connect, open, disconnect,
    switchNetwork: () => { if (choice) void open(choice, false, true); } };
}
