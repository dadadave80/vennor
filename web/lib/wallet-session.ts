import type { Address, EIP1193Provider } from "viem";
import { publicChain } from "./chain";
import { DeploymentMismatchError, NoAccountError, RpcUnavailableError, WrongChainError } from "./client";
import { friendlyError } from "./errors";
import { forkNetworkMessage as forkMessage, type WalletChoice } from "./wallets";

export type Phase = "no-wallet" | "disconnected" | "prompting" | "verifying" | "wrong-chain" | "rpc-error" | "mismatch" | "ready";
export type SessionState<S> = {
  phase: Phase;
  wallets: WalletChoice[];
  wallet: WalletChoice | null;
  /** While re-verifying after a wallet event, the previous session stays mounted with inert set. */
  session: S | null;
  /** The wallet's account while a verification failure leaves no session, so the page still shows who is connected. */
  account?: Address;
  inert: boolean;
  error: string;
  notice: string;
};
export type SessionEvent<S> =
  | { type: "wallets"; wallets: WalletChoice[] }
  | { type: "start"; wallet: WalletChoice; phase: "prompting" | "verifying" }
  | { type: "ready"; session: S; notice: string }
  | { type: "notice"; notice: string }
  | { type: "fail"; phase: "wrong-chain" | "rpc-error" | "mismatch"; error: string; account?: Address }
  | { type: "reset"; error?: string; notice?: string };
export type SessionConfig = {
  manifest: { chainId: number; vaults: readonly { vault: string }[] };
  publicNetwork: boolean;
  environment: string;
};
type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const walletKey = "vennor.wallet";
export const disconnectedKey = "vennor.wallet.disconnected";
export const disconnectedNotice = "Disconnected from this site. Your wallet may still list it as connected.";

const idle = (wallets: WalletChoice[]): Phase => (wallets.length ? "disconnected" : "no-wallet");
const storeKey = (w: WalletChoice) => w.rdns || w.id;

export function initialSession<S>(): SessionState<S> {
  return { phase: "no-wallet", wallets: [], wallet: null, session: null, inert: false, error: "", notice: "" };
}

export function reduce<S>(state: SessionState<S>, event: SessionEvent<S>): SessionState<S> {
  switch (event.type) {
    case "wallets":
      return {
        ...state,
        wallets: event.wallets,
        phase: state.phase === "no-wallet" || state.phase === "disconnected" ? idle(event.wallets) : state.phase,
      };
    case "start": {
      const session = state.wallet === event.wallet ? state.session : null;
      return { ...state, phase: event.phase, wallet: event.wallet, session, inert: session !== null, error: "", notice: "",
        account: event.wallet === state.wallet ? state.account : undefined };
    }
    case "ready":
      return { ...state, phase: "ready", session: event.session, account: undefined, inert: false, error: "", notice: event.notice };
    case "notice":
      return { ...state, notice: event.notice };
    case "fail":
      return { ...state, phase: event.phase, session: null, account: event.account ?? (state.session as { account?: Address } | null)?.account ?? state.account,
        inert: false, error: event.error, notice: "" };
    case "reset":
      return {
        ...state,
        phase: idle(state.wallets),
        wallet: null,
        session: null,
        account: undefined,
        inert: false,
        error: event.error ?? "",
        notice: event.notice ?? "",
      };
  }
}

/** The primary button's label. It follows the phase only. */
export function actionLabel(phase: Phase, network: string) {
  switch (phase) {
    case "prompting": return "Confirm in your wallet…";
    case "verifying": return "Verifying deployment…";
    case "wrong-chain": return "Switch to " + network;
    case "rpc-error": return "Retry";
    case "mismatch": return "Reconnect";
    default: return "Connect wallet";
  }
}

/** Open the current page inside a mobile wallet's browser. */
export function walletDeepLinks(href: string) {
  const url = new URL(href);
  const encoded = encodeURIComponent(url.href);
  return [
    { name: "MetaMask", url: "https://metamask.app.link/dapp/" + url.host + url.pathname + url.search },
    { name: "Coinbase Wallet", url: "https://go.cb-w.com/dapp?cb_url=" + encoded },
    { name: "Rainbow", url: "https://rnbwapp.com/dapp?url=" + encoded },
  ];
}

export function createSessionController<C extends SessionConfig, S extends { account: Address }>(deps: {
  config: C | null;
  storage?: KeyValueStore;
  /** Reads eth_accounts (never prompts), checks the chain and verifies the deployment. */
  open: (provider: EIP1193Provider, config: C, active: () => boolean, notify: (notice: string) => void) => Promise<S>;
  switchNetwork: (provider: EIP1193Provider, chainId: number, publicNetwork: boolean) => Promise<void>;
}) {
  let state = initialSession<S>();
  let config = deps.config;
  let generation = 0;
  let detach: (() => void) | null = null;
  let cancelTo: SessionEvent<S> | null = null;
  /** A switch to the deployment's chain arrived while a verification was running; it is honoured if that run saw the old chain. */
  let deferredSwitch = false;
  const tried = new Set<string>();
  const subscribers = new Set<() => void>();
  const store = {
    get: (k: string) => { try { return deps.storage?.getItem(k) ?? null; } catch { return null; } },
    set: (k: string, v: string) => { try { deps.storage?.setItem(k, v); } catch {} },
    remove: (k: string) => { try { deps.storage?.removeItem(k); } catch {} },
  };
  const emit = (event: SessionEvent<S>) => {
    state = reduce(state, event);
    for (const fn of subscribers) fn();
  };
  const configKey = (c: C | null) => c ? c.manifest.chainId + ":" + c.manifest.vaults.map((v) => v.vault).join(",") : "";
  const fork = () => config !== null && config.manifest.chainId === publicChain.id && !config.publicNetwork;

  const stopListening = () => { detach?.(); detach = null; };
  const reset = (event: Omit<Extract<SessionEvent<S>, { type: "reset" }>, "type"> = {}) => {
    stopListening();
    emit({ type: "reset", ...event });
  };
  const listen = (wallet: WalletChoice) => {
    if (detach) return;
    const provider = wallet.provider;
    const accountsChanged = (accounts: readonly string[]) => {
      if (state.phase === "prompting") return;
      const next = accounts[0];
      if (!next) {
        ++generation;
        return reset({ notice: "Your wallet disconnected this site." });
      }
      if (state.phase === "ready" && state.session?.account.toLowerCase() === next.toLowerCase()) return;
      void connect(wallet, false);
    };
    const chainChanged = (chainId: string) => {
      if (state.phase === "prompting") return;
      const target = !!config && BigInt(chainId) === BigInt(config.manifest.chainId);
      if (state.phase === "ready" && target) return;
      // The wallet announces the switch it just made while that chain is already being verified. Starting a second
      // verification would double every read; if the running one read the old chain, its wrong-chain result retries.
      if (state.phase === "verifying" && target) {
        deferredSwitch = true;
        return;
      }
      void connect(wallet, false);
    };
    const disconnected = () => { ++generation; reset({ notice: "Wallet disconnected." }); };
    provider.on("accountsChanged", accountsChanged);
    provider.on("chainChanged", chainChanged);
    provider.on("disconnect", disconnected);
    detach = () => {
      provider.removeListener("accountsChanged", accountsChanged);
      provider.removeListener("chainChanged", chainChanged);
      provider.removeListener("disconnect", disconnected);
    };
  };

  async function connect(wallet: WalletChoice, prompt: boolean) {
    const id = ++generation;
    deferredSwitch = false;
    if (state.wallet !== wallet) stopListening();
    const previous = state.wallet === wallet ? state.session?.account : undefined;
    try {
      if (!config) throw Error("The deployment is unavailable.");
      const current = config;
      if (prompt) {
        cancelTo = { type: "reset" };
        emit({ type: "start", wallet, phase: "prompting" });
        await wallet.provider.request({ method: "eth_requestAccounts" });
        if (id !== generation) return;
        store.set(walletKey, storeKey(wallet));
        store.remove(disconnectedKey);
      }
      emit({ type: "start", wallet, phase: "verifying" });
      listen(wallet);
      const session = await deps.open(wallet.provider, current, () => id === generation, (notice) => {
        if (id === generation) emit({ type: "notice", notice });
      });
      if (id !== generation) return;
      const changed = previous !== undefined && previous.toLowerCase() !== session.account.toLowerCase();
      emit({ type: "ready", session, notice: changed ? "Account changed. The panel now shows the new account." : "" });
    } catch (e) {
      if (id !== generation) return;
      if (e instanceof WrongChainError && deferredSwitch) return void connect(wallet, false);
      if (e instanceof WrongChainError) emit({ type: "fail", phase: "wrong-chain", error: fork() ? forkMessage : e.message });
      else if (e instanceof DeploymentMismatchError) emit({ type: "fail", phase: "mismatch", error: fork() ? forkMessage : e.message });
      else if (e instanceof RpcUnavailableError) emit({ type: "fail", phase: "rpc-error", error: fork() ? forkMessage : e.message, account: e.account });
      else if (e instanceof NoAccountError && !prompt) reset();
      else reset({ error: friendlyError(e).message });
    }
  }

  async function switchNetwork() {
    const wallet = state.wallet;
    if (!wallet || !config || state.phase !== "wrong-chain") return;
    const id = ++generation;
    cancelTo = { type: "fail", phase: "wrong-chain", error: "" };
    emit({ type: "start", wallet, phase: "prompting" });
    try {
      await deps.switchNetwork(wallet.provider, config.manifest.chainId, config.publicNetwork);
    } catch (e) {
      if (id === generation) emit({ type: "fail", phase: "wrong-chain", error: friendlyError(e).message });
      return;
    }
    if (id === generation) await connect(wallet, false);
  }

  function restore() {
    if (state.wallet || !config || store.get(disconnectedKey)) return;
    const saved = store.get(walletKey);
    const wallet = saved ? state.wallets.find((w) => storeKey(w) === saved) : undefined;
    if (!saved || !wallet || tried.has(saved)) return;
    tried.add(saved);
    void connect(wallet, false);
  }

  return {
    getState: () => state,
    subscribe(fn: () => void) {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
    setWallets(wallets: WalletChoice[]) {
      emit({ type: "wallets", wallets });
      if (state.wallet && state.phase !== "prompting") listen(state.wallet);
      restore();
    },
    setConfig(next: C | null) {
      if (configKey(next) === configKey(config)) return;
      config = next;
      if (state.wallet) void connect(state.wallet, false);
      else restore();
    },
    connect: (wallet: WalletChoice) => connect(wallet, true),
    retry: () => (state.wallet ? connect(state.wallet, false) : Promise.resolve()),
    switchNetwork,
    cancel() {
      if (state.phase !== "prompting" || !cancelTo) return;
      ++generation;
      if (cancelTo.type === "reset") reset();
      else emit(cancelTo);
    },
    disconnect() {
      ++generation;
      store.set(disconnectedKey, "1");
      reset({ notice: disconnectedNotice });
    },
    /** Stops listening to wallet events; setWallets resumes. */
    pause: stopListening,
  };
}
