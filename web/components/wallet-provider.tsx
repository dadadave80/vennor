"use client";

import { RainbowKitProvider, useConnectModal, lightTheme, darkTheme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider, useMutationState } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { WagmiProvider, useAccountEffect, useConfig, useConnectors } from "wagmi";
import { reconnect } from "wagmi/actions";
import { createWalletConfig } from "@/lib/wallet-config";
import { rememberWallet, savedWallet, walletPreference } from "@/lib/wallet-session";

function brandTheme(base: typeof lightTheme | typeof darkTheme) {
  const theme = base({ accentColor: "var(--cobalt)", accentColorForeground: "var(--surface)", borderRadius: "medium" });
  theme.fonts.body = '"DM Sans Variable", Arial, sans-serif';
  Object.assign(theme.colors, {
    modalBackground: "var(--surface)", modalText: "var(--ink)", modalTextSecondary: "var(--muted)",
    modalTextDim: "var(--muted)", generalBorder: "var(--line)", generalBorderDim: "var(--line-light)",
    closeButton: "var(--muted)", closeButtonBackground: "var(--selection)", selectedOptionBorder: "var(--cobalt)",
    profileForeground: "var(--background)", downloadTopCardBackground: "var(--selection)",
    downloadBottomCardBackground: "var(--background)", menuItemBackground: "var(--selection)",
    standby: "var(--orange)", actionButtonBorder: "var(--line)", error: "var(--danger)",
  });
  return theme;
}
const light = brandTheme(lightTheme), dark = brandTheme(darkTheme);
function watchTheme(sync: () => void) {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  media.addEventListener("change", sync);
  return () => { observer.disconnect(); media.removeEventListener("change", sync); };
}
function isDark() {
  const explicit = document.documentElement.dataset.theme;
  return explicit ? explicit === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
}

function WalletAvailability() {
  return <p className="wallet-availability">No wallet detected. Open this page in a wallet browser or <a href="https://metamask.io/download/" target="_blank" rel="noreferrer">install a browser wallet</a>.</p>;
}

function RestoreWallet() {
  const config = useConfig(), connectors = useConnectors();
  const attempted = useRef(false);
  useAccountEffect({ onConnect({ connector }) { if (connector) rememberWallet(walletPreference(connector)); } });
  useEffect(() => {
    const id = savedWallet();
    const connector = id && connectors.find(c => walletPreference(c) === id);
    if (!connector || attempted.current) return;
    // Wagmi hydrates its store on mount. Restore only the connector this visitor previously chose.
    const timer = setTimeout(() => {
      if (config.state.status !== "disconnected" || savedWallet() !== id) return;
      attempted.current = true;
      void reconnect(config, { connectors: [connector] });
    }, 0);
    return () => clearTimeout(timer);
  }, [config, connectors]);
  return null;
}

function WalletDialogEvents({ opened }: { opened: (time: number) => void }) {
  const {connectModalOpen} = useConnectModal();
  useEffect(() => { if (connectModalOpen) opened(Date.now()); }, [connectModalOpen, opened]);
  return null;
}

function WalletDialogs({children}: {children: ReactNode}) {
  const connectors = useConnectors();
  const darkMode = useSyncExternalStore(watchTheme, isDark, () => false);
  const mutations = useMutationState({
    filters: { mutationKey: ["connect"], exact: true },
    select: mutation => mutation.state,
  });
  const [openedAt, opened] = useState(0);
  const last = mutations.at(-1);
  const mobileFailure = last?.error && last.submittedAt >= openedAt && typeof navigator !== "undefined" &&
    /iPhone|iPad|Android/i.test(navigator.userAgent);
  const disclaimer = connectors.length === 0 ? WalletAvailability : mobileFailure ? WalletRetry : undefined;
  return <RainbowKitProvider theme={darkMode ? dark : light} modalSize="compact" appInfo={{ appName: "Vennor", learnMoreUrl: "https://ethereum.org/en/wallets/find-wallet/", disclaimer }}>
    <WalletDialogEvents opened={opened} /><RestoreWallet />{children}
  </RainbowKitProvider>;
}

function WalletRetry() {
  return <p className="wallet-availability" role="alert">Connection declined or unavailable. Select a wallet to try again.</p>;
}

export function WalletProvider({ children, publicNetwork }: { children: ReactNode; publicNetwork: boolean }) {
  const [{ config, discover }] = useState(() => createWalletConfig(publicNetwork ? process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim() : ""));
  useEffect(discover, [discover]);
  const [queries] = useState(() => new QueryClient());
  return <WagmiProvider config={config} reconnectOnMount={false}>
    <QueryClientProvider client={queries}>
      <WalletDialogs>{children}</WalletDialogs>
    </QueryClientProvider>
  </WagmiProvider>;
}
