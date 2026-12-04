import { createRequire } from "node:module";
import { expect, test } from "bun:test";
import { connect, disconnect, getAccount, reconnect } from "wagmi/actions";
import type { EIP1193Provider } from "viem";
import { createWalletConfig } from "../lib/wallet-config";
import { disconnectedKey, rememberWallet, savedWallet, sameConnection, verificationFailure, walletKey, watchWalletIdentity } from "../lib/wallet-session";
import { DeploymentMismatchError, RpcUnavailableError, WrongChainError } from "../lib/client";
import { forkNetworkMessage } from "../lib/wallets";

const alice = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", bob = "0x2269B97D8d3213308c995736E5B159294358C413";
function browser() {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const host = Object.assign(new EventTarget(), { localStorage, location: new URL("http://127.0.0.1:3000"), ethereum: undefined as EIP1193Provider | undefined });
  Object.defineProperty(globalThis, "window", { configurable: true, value: host });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
  return {host, localStorage, close() {
    if (prior) Object.defineProperty(globalThis, "window", prior); else Reflect.deleteProperty(globalThis, "window");
    if (priorStorage) Object.defineProperty(globalThis, "localStorage", priorStorage); else Reflect.deleteProperty(globalThis, "localStorage");
  }};
}

test("migration retains an explicit disconnect, then remembers the wallet chosen in the dialog", () => {
  const b = browser();
  try {
    b.localStorage.setItem(walletKey, "legacy");
    expect(savedWallet()).toBe("injected");
    b.localStorage.setItem(disconnectedKey, "1");
    expect(savedWallet()).toBeNull();
    rememberWallet("io.test.wallet");
    expect(savedWallet()).toBe("io.test.wallet");
    expect(b.localStorage.getItem(disconnectedKey)).toBeNull();
    rememberWallet(null);
    expect(savedWallet()).toBeNull();
    expect(b.localStorage.getItem(walletKey)).toBeNull();
  } finally { b.close(); }
});

test("the injected connector preserves the wallet network, tracks account changes and reconnects without prompting", async () => {
  const b = browser();
  const requests: string[] = [];
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  let accounts = [alice], chain = "0x1";
  b.host.ethereum = {
    async request({method}: {method: string}) {
      requests.push(method);
      if (method === "eth_requestAccounts" || method === "eth_accounts") return accounts;
      if (method === "eth_chainId") return chain;
      throw Object.assign(Error("unsupported"), {code: 4200});
    },
    on(event: string, fn: (value: unknown) => void) { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event)!.add(fn); },
    removeListener(event: string, fn: (value: unknown) => void) { handlers.get(event)?.delete(fn); },
  } as unknown as EIP1193Provider;
  const emit = (event: string, value: unknown) => handlers.get(event)?.forEach(f => f(value));
  try {
    const {config, discover} = createWalletConfig("");
    discover();
    const [connector] = config.connectors;
    expect(connector!.type).toBe("injected");
    expect(requests).not.toContain("eth_requestAccounts");
    await connect(config, {connector: connector!, chainId: 1301});
    expect(getAccount(config).chainId).toBe(1);
    expect(requests).not.toContain("wallet_switchEthereumChain");
    chain = "0x515"; emit("chainChanged", chain);
    expect(sameConnection(config, connector!, alice, 1301)).toBe(true);
    let revision = 0;
    const stop = watchWalletIdentity(config, () => { revision++; });
    emit("accountsChanged", [bob]);
    emit("accountsChanged", [alice]);
    expect(revision).toBe(2);
    stop();
    accounts = [bob]; emit("accountsChanged", accounts);
    expect(sameConnection(config, connector!, alice, 1301)).toBe(false);
    expect(sameConnection(config, connector!, bob, 1301)).toBe(true);
    const prompts = requests.filter(m => m === "eth_requestAccounts").length;
    const reload = createWalletConfig("");
    const reloaded = reload.config;
    reload.discover();
    await reconnect(reloaded, {connectors: reloaded.connectors});
    expect(getAccount(reloaded).address).toBe(bob);
    expect(requests.filter(m => m === "eth_requestAccounts")).toHaveLength(prompts);
    await disconnect(config);
    expect(sameConnection(config, connector!, bob, 1301)).toBe(false);
  } finally { b.close(); }
});

test("an injected prompt that completes after cancellation cannot reconnect the account", async () => {
  const b = browser();
  let release!: (accounts: string[]) => void;
  const waiting = new Promise<string[]>(resolve => { release = resolve; });
  b.host.ethereum = {
    async request({method}: {method: string}) {
      if (method === "eth_requestAccounts") return waiting;
      if (method === "eth_accounts") return [alice];
      if (method === "eth_chainId") return "0x515";
      throw Object.assign(Error("unsupported"), {code: 4200});
    },
    on() {}, removeListener() {},
  } as unknown as EIP1193Provider;
  try {
    const {config, discover} = createWalletConfig("");
    discover();
    const pending = connect(config, { connector: config.connectors[0]! });
    await new Promise(resolve => setTimeout(resolve, 0));
    await disconnect(config);
    release([alice]);
    await expect(pending).rejects.toThrow("cancelled");
    expect(getAccount(config).isDisconnected).toBe(true);
  } finally { b.close(); }
});

test("failed verification offers recovery for the selected deployment and never advertises a public switch for its fork", () => {
  expect(verificationFailure(new RpcUnavailableError("Retry the read"),1301,true)).toEqual({phase:"rpc-error",error:"Retry the read"});
  expect(verificationFailure(new DeploymentMismatchError("hook"),1301,true).phase).toBe("mismatch");
  for (const failure of [new WrongChainError(),new RpcUnavailableError(),new DeploymentMismatchError("hook")]) {
    expect(verificationFailure(failure,1301,false).error).toBe(forkNetworkMessage);
  }
});

function announced(b: ReturnType<typeof browser>, rdns: string, address: string, approve = async () => [address]) {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const calls: string[] = [];
  const provider = {
    async request({method}: {method: string}) {
      calls.push(method);
      if (method === "eth_requestAccounts") return approve();
      if (method === "eth_accounts") return [address];
      if (method === "eth_chainId") return "0x515";
      throw Object.assign(Error("unsupported"), {code: 4200});
    },
    on(event: string, handler: (value: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    removeListener(event: string, handler: (value: unknown) => void) { listeners.get(event)?.delete(handler); },
  };
  const info = { name: rdns, rdns, uuid: crypto.randomUUID(), icon: "data:image/svg+xml,<svg/>" };
  const emit = (event: string, value: unknown) => listeners.get(event)?.forEach(fn => fn(value));
  return { calls,
    announce: () => b.host.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } })),
    unsolicited: () => { emit("connect", {chainId: "0x515"}); emit("accountsChanged", [address]); },
  };
}

test("duplicate announcements and unsolicited events cannot connect a disconnected site or replace a selected wallet", async () => {
  const b = browser();
  try {
    b.localStorage.setItem(disconnectedKey, "1");
    const {config, discover} = createWalletConfig("");
    discover();
    const one = announced(b, "test.one", alice), two = announced(b, "test.two", bob);
    one.announce(); one.announce(); two.announce();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(config.connectors.map(c => c.id)).toEqual(["test.one", "test.two"]);
    one.unsolicited(); two.unsolicited();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getAccount(config).isDisconnected).toBe(true);
    expect([...one.calls,...two.calls]).toEqual([]);
    await connect(config,{connector: config.connectors[0]!});
    expect(getAccount(config).address).toBe(alice);
    two.unsolicited();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(two.calls).toEqual([]);
    expect(getAccount(config).address).toBe(alice);
    await disconnect(config);
    one.unsolicited();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getAccount(config).isDisconnected).toBe(true);
  } finally { b.close(); }
});


test("a cancelled wallet returning during the next prompt leaves that new request active", async () => {
  const b = browser();
  try {
    let finishFirst!: (addresses: string[]) => void, finishSecond!: (addresses: string[]) => void;
    const {config, discover} = createWalletConfig();
    discover();
    const first = announced(b, "test.first", alice, () => new Promise(resolve => { finishFirst = resolve; }));
    const second = announced(b, "test.second", bob, () => new Promise(resolve => { finishSecond = resolve; }));
    first.announce();
    second.announce();
    const [one, two] = config.connectors;
    const stale = connect(config, {connector: one!});
    await new Promise(resolve => setTimeout(resolve, 0));
    await disconnect(config);
    const active = connect(config, {connector: two!});
    await new Promise(resolve => setTimeout(resolve, 0));
    finishFirst([alice]);
    await expect(stale).rejects.toThrow("cancelled");
    expect(getAccount(config).status).toBe("connecting");
    finishSecond([bob]);
    await active;
    expect(getAccount(config).address).toBe(bob);
  } finally { b.close(); }
});

test("RainbowKit's installed QR renderer encodes a pairing URI with its zero-border grid", async () => {
  const fromRainbowKit = createRequire(import.meta.resolve("@rainbow-me/rainbowkit"));
  const qr = await import(fromRainbowKit.resolve("cuer/QrCode"));
  const value = "wc:" + "1".repeat(64) + "@2?relay-protocol=irn&symKey=" + "2".repeat(64);
  const {grid, edgeLength} = qr.create(value);
  expect(grid).toHaveLength(edgeLength);
  expect(edgeLength).toBeGreaterThan(20);
  expect(grid[0][0]).toBe(true);
});
