import type { WalletDetailsParams } from "@rainbow-me/rainbowkit";
import type { Config, Connector } from "wagmi";
import { getAccount } from "wagmi/actions";
import type { Address } from "viem";
import { DeploymentMismatchError, WrongChainError } from "./client";
import { friendlyError } from "./errors";
import { publicChain } from "./chain";
import { forkNetworkMessage } from "./wallets";

export const walletKey = "vennor.wallet";
export const disconnectedKey = "vennor.wallet.disconnected";

export function walletPreference(connector: Connector) {
  const details = (connector as Connector & Partial<WalletDetailsParams>).rkDetails;
  if (connector.type === "walletConnect" && details) {
    return [connector.type, details.id, details.isWalletConnectModalConnector ? "modal" : "inline"].join("/");
  }
  return connector.id;
}

export function savedWallet() {
  try {
    if (localStorage.getItem(disconnectedKey)) return null;
    const id = localStorage.getItem(walletKey);
    return id === "legacy" ? "injected" : id;
  } catch { return null; }
}

export function rememberWallet(id: string | null) {
  try {
    if (id) {
      localStorage.setItem(walletKey, id);
      localStorage.removeItem(disconnectedKey);
    } else {
      localStorage.removeItem(walletKey);
      localStorage.setItem(disconnectedKey, "1");
    }
  } catch { /* Storage is optional for an interactive session. */ }
}

/** The revision changes synchronously even if React batches A → B → A into a single render. */
export function watchWalletIdentity(config: Config, changed: () => void) {
  return config.subscribe(state => {
    const selected = state.current && state.connections.get(state.current);
    return selected ? [state.current, selected.accounts[0]?.toLowerCase(), selected.chainId].join("/") : "";
  }, changed);
}

/** Also checked immediately before a write, since React may not have rendered the connector event yet. */
export function sameConnection(config: Config, connector: Connector, account: Address, chainId: number) {
  const current = getAccount(config);
  return current.status === "connected" && current.connector?.uid === connector.uid &&
    current.address?.toLowerCase() === account.toLowerCase() && current.chainId === chainId;
}

export function verificationFailure(error: unknown, id: number, publicNetwork: boolean) {
  const phase = error instanceof WrongChainError ? "wrong-chain" : error instanceof DeploymentMismatchError ? "mismatch" : "rpc-error";
  return {
    phase,
    error: !publicNetwork && id === publicChain.id ? forkNetworkMessage :
      (error instanceof Error ? error.message : friendlyError(error).message),
  } as const;
}
