"use client";
import { useEffect, useMemo, useRef, useLayoutEffect, useState } from "react";
import { useAccount, useConfig, useDisconnect } from "wagmi";
import type { EIP1193Provider } from "viem";
import { openSession, type WorkspaceSession } from "@/lib/client";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { publicChain } from "@/lib/chain";
import { friendlyError } from "@/lib/errors";
import { sameConnection, rememberWallet, verificationFailure, watchWalletIdentity } from "@/lib/wallet-session";
import { forkNetworkMessage, switchWalletNetwork } from "@/lib/wallets";

export function useWorkspaceWallet(deployment: WorkspaceDeployment | null) {
  const config = useConfig();
  const { address, chainId, connector, status } = useAccount();
  const { disconnectAsync } = useDisconnect();
  const [revision, refresh] = useState(0);
  const identity = useRef(0);
  const [notice, setNotice] = useState("");
  useLayoutEffect(() => {
    let previous = config.state.current;
    return watchWalletIdentity(config, () => {
      const current = config.state.current;
      if (previous) setNotice(current ? "Wallet account or network changed." : "Disconnected from this site.");
      else if (current) setNotice("");
      previous = current;
      identity.current++;
      refresh(n => n + 1);
    });
  }, [config]);
  const scope = useMemo(() => ({ deployment, address, chainId, connector, revision }), [deployment, address, chainId, connector, revision]);
  const [read, setRead] = useState<{ scope: typeof scope; session?: WorkspaceSession; phase: "ready" | "wrong-chain" | "mismatch" | "rpc-error" | "verifying"; message?: string }>();
  const [switching, setSwitching] = useState<typeof scope>();
  const [switchError, setSwitchError] = useState<{scope: typeof scope; message: string}>();
  const current = read?.scope === scope ? read : undefined;
  const wrongChain = deployment && chainId !== deployment.manifest.chainId;
  const fork = !!deployment && !deployment.publicNetwork && deployment.manifest.chainId === publicChain.id;

  useEffect(() => {
    if (status !== "connected" || !deployment || !connector || !address || chainId === undefined || wrongChain) return;
    let live = true;
    const verifiedIdentity = identity.current;
    const active = () => live && verifiedIdentity === identity.current && sameConnection(config, connector, address, chainId);
    async function verify() {
      const provider = await connector!.getProvider() as EIP1193Provider;
      if (!active()) return;
      const session = await openSession(provider, deployment!, false, active, message => {
        if (active()) setRead({scope, phase: "verifying", message});
      });
      if (!active()) return;
      if (session.account.toLowerCase() !== address!.toLowerCase()) {
        setRead({scope, phase: "mismatch", message: "Your wallet reports another account. Select the intended account, then retry verification."});
      } else setRead({scope, phase: "ready", session});
    }
    verify().catch(error => {
      if (!active()) return;
      const failure = verificationFailure(error, deployment.manifest.chainId, deployment.publicNetwork);
      setRead({scope, phase: failure.phase, message: failure.error});
    });
    return () => { live = false; };
  }, [status, scope, config, deployment, connector, address, chainId, wrongChain]);

  const phase = status === "connecting" || status === "reconnecting" ? "prompting" :
    status !== "connected" ? "disconnected" : wrongChain ? "wrong-chain" : current?.phase ?? "verifying";
  async function switchNetwork() {
    if (!connector || !deployment || switching === scope) return;
    setSwitching(scope);
    setSwitchError(undefined);
    try {
      const provider = await connector.getProvider() as EIP1193Provider;
      await switchWalletNetwork(provider, deployment.manifest.chainId, deployment.publicNetwork);
      const switched = await connector.getChainId();
      if (switched !== chainId) connector.emitter.emit("change", { chainId: switched });
      else refresh(n => n + 1);
    } catch (e) {
      setSwitchError({scope, message: fork ? forkNetworkMessage : friendlyError(e).message});
    } finally { setSwitching(undefined); }
  }
  async function disconnect() {
    rememberWallet(null);
    await disconnectAsync();
    setNotice("Disconnected from this site.");
  }
  return {
    address, connector, phase, session: phase === "ready" ? current?.session ?? null : null,
    inert: phase !== "ready", switching: switching === scope, switchNetwork,
    error: switchError?.scope === scope ? switchError.message : current?.message || (wrongChain && fork ? forkNetworkMessage : ""),
    disconnect, notice,
    retry: () => refresh(n => n + 1),
  };
}
export type WorkspaceWallet = ReturnType<typeof useWorkspaceWallet>;
