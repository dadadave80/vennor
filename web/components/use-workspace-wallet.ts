"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { openSession } from "@/lib/client";
import type { WorkspaceDeployment } from "@/lib/deployment";
import { createSessionController } from "@/lib/wallet-session";
import { discoverWallets, switchWalletNetwork } from "@/lib/wallets";

const browserStorage = {
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => localStorage.setItem(key, value),
  removeItem: (key: string) => localStorage.removeItem(key),
};

export function useWorkspaceWallet(config: WorkspaceDeployment | null) {
  const [discovered, setDiscovered] = useState(false);
  const [controller] = useState(() => createSessionController({
    config,
    storage: browserStorage,
    open: (provider, c: WorkspaceDeployment, active, notify) => openSession(provider, c, false, active, notify),
    switchNetwork: switchWalletNetwork,
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  useEffect(() => {
    const stop = discoverWallets(window, controller.setWallets);
    setDiscovered(true);
    return () => { stop(); controller.pause(); };
  }, [controller]);
  useEffect(() => controller.setConfig(config), [controller, config]);
  return {
    ...state,
    available: discovered && config !== null,
    connect: controller.connect,
    retry: controller.retry,
    switchNetwork: controller.switchNetwork,
    cancel: controller.cancel,
    disconnect: controller.disconnect,
  };
}
export type WorkspaceWallet = ReturnType<typeof useWorkspaceWallet>;
