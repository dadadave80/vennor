import { connectorsForWallets, type WalletDetailsParams } from "@rainbow-me/rainbowkit";
import { rainbowWallet, walletConnectWallet } from "@rainbow-me/rainbowkit/wallets";
import { createStore } from "mipd";
import { createConfig, createConnector, custom, injected, type Config, type Connector, type CreateConnectorFn } from "wagmi";
import { getAccount } from "wagmi/actions";
import type { EIP1193Provider } from "viem";
import { publicChain } from "./chain";
import { rememberWallet, savedWallet } from "./wallet-session";

export function createWalletConfig(projectId?: string) {
  let pending: symbol | undefined;
  const providers = new Map<EIP1193Provider, Connector>();
  function withPolicy(factory: CreateConnectorFn) {
    return createConnector(params => {
      const source = factory(params);
      return {
        ...source,
        // Both relay sessions and browser wallets can announce accounts after a prompt was dismissed.
        // An explicit connect or authorized reconnect selects the connector.
        onConnect() {},
        onAccountsChanged(this: Connector, accounts: string[]) {
          if (config.state.current === params.emitter.uid) source.onAccountsChanged.call(this, accounts);
        },
        async connect(this: Connector, options) {
          const attempt = Symbol();
          pending = attempt;
          try {
            // RainbowKit requests its first supported chain when connecting. Network switches are explicit here.
            const result = await source.connect.call(this, source.type === "injected" ? { ...options, chainId: undefined } : options);
            if (pending !== attempt) throw Error("The wallet request was cancelled.");
            return result;
          } finally {
            if (pending === attempt) pending = undefined;
          }
        },
      } as ReturnType<CreateConnectorFn>;
    });
  }

  const pairing = projectId ? connectorsForWallets([{ groupName: "Mobile wallets", wallets: [rainbowWallet, walletConnectWallet] }],
    { appName: "Vennor", projectId }) : [];
  const config: Config = createConfig({ chains: [publicChain], connectors: pairing.map(withPolicy), multiInjectedProviderDiscovery: false, ssr: true,
    // Even RainbowKit's ancillary account reads must follow the chosen wallet on a same-ID fork.
    transports: { [publicChain.id]: custom({ async request(args) {
      const provider = await getAccount(config).connector?.getProvider() as EIP1193Provider | undefined;
      if (!provider) throw Error("Connect a wallet to read its account.");
      return provider.request(args);
    } }, { retryCount: 0 }) },
  });
  config.subscribe(state => state, (state, previous) => {
    if (state.status !== "disconnected" || !pending) return;
    // disconnect() clears the connections map. A stale connect() rejection only updates status.
    if (state.connections !== previous.connections) pending = undefined;
    else if (previous.status === "connecting") config.setState({ ...state, status: "connecting" });
  });

  function discover() {
    const mipd = createStore();
    const legacy = window.ethereum;
    function add(id: string, name: string, iconUrl: string, provider: EIP1193Provider) {
      const previous = providers.get(provider);
      if (previous && (previous.id !== "injected" || id === "injected")) return;
      if (config.connectors.some(c => c.id === id)) return;
      const factory = injected({ target: { id, name, icon: iconUrl, provider } });
      // RainbowKit's mobile picker lists only connectors with wallet display metadata.
      const metadata: WalletDetailsParams = { rkDetails: { id, name, iconUrl, iconBackground: "var(--surface)",
        index: providers.size, groupIndex: 0, groupName: "Installed", installed: true, isRainbowKitConnector: true } };
      const registered = config._internal.connectors.setup(withPolicy(params => ({ ...factory(params), ...metadata })));
      providers.set(provider, registered);
      config._internal.connectors.setState(current => [...current.filter(c => c !== previous), registered]);
      if (provider === legacy && id !== "injected" && savedWallet() === "injected") rememberWallet(id);
    }
    const stop = mipd.subscribe(details => {
      for (const {info, provider} of details) {
        if (typeof info?.rdns !== "string" || !info.rdns || typeof info.name !== "string" || !info.name.trim() || (typeof info.icon !== "string" || !info.icon.startsWith("data:image/")) ||
            typeof provider?.request !== "function" || typeof provider.on !== "function" || typeof provider.removeListener !== "function") continue;
        add(info.rdns, info.name.trim().slice(0,80), info.icon, provider as EIP1193Provider);
      }
    }, {emitImmediately:true});
    if (legacy && !providers.has(legacy)) add("injected", "Browser Wallet", "/brand/vennor-mark.svg", legacy);
    return () => { stop(); mipd.destroy(); };
  }
  return {config, discover};
}
