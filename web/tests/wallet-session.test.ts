import { expect, test } from "bun:test";
import type { Address, EIP1193Provider } from "viem";
import { NoAccountError, RpcUnavailableError, WrongChainError } from "../lib/client";
import {
  actionLabel,
  createSessionController,
  disconnectedNotice,
  type SessionConfig,
  walletDeepLinks,
} from "../lib/wallet-session";
import { switchWalletNetwork, type WalletChoice } from "../lib/wallets";

const alice = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" as Address;
const bob = "0x2269B97D8d3213308c995736E5B159294358C413" as Address;
const config: SessionConfig = { manifest: { chainId: 1301, vaults: [{ vault: bob }] }, publicNetwork: true, environment: "Unichain Sepolia" };

function stubWallet(opts: { accounts?: Address[]; chainId?: number; switchError?: unknown; uuid?: string } = {}) {
  const calls: string[] = [];
  const handlers = new Map<string, (value: never) => void>();
  let accounts = opts.accounts ?? [alice], chainId = opts.chainId ?? 1301;
  const provider = {
    async request({ method }: { method: string }) {
      calls.push(method);
      if (method === "eth_requestAccounts" || method === "eth_accounts") return accounts;
      if (method === "eth_chainId") return "0x" + chainId.toString(16);
      if (method === "wallet_switchEthereumChain" && opts.switchError) throw opts.switchError;
    },
    on: (event: string, fn: (value: never) => void) => { handlers.set(event, fn); },
    removeListener: (event: string) => { handlers.delete(event); },
  } as unknown as EIP1193Provider;
  const wallet: WalletChoice = { id: opts.uuid ?? crypto.randomUUID(), rdns: "io.test.wallet", name: "Test wallet", provider };
  const emit = (event: string, value: unknown) => handlers.get(event)?.(value as never);
  return { wallet, calls, handlers, emit, setAccounts: (a: Address[]) => { accounts = a; }, setChain: (id: number) => { chainId = id; } };
}

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

/** Mirrors openSession without the chain reads: eth_accounts, eth_chainId, then a session. */
function controller(storage = memoryStorage(), opens: { account: Address; resolve?: () => void }[] = [], gate?: () => Promise<void>) {
  return createSessionController({
    config,
    storage,
    open: async (provider, c, _active) => {
      const [account] = (await provider.request({ method: "eth_accounts" })) as Address[];
      if (!account) throw new NoAccountError("No wallet account is connected.");
      if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(c.manifest.chainId)) {
        throw new WrongChainError("Switch your wallet to Unichain Sepolia.");
      }
      await gate?.();
      const session = { account };
      opens.push(session);
      return session;
    },
    switchNetwork: switchWalletNetwork,
  });
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("a rejected network switch keeps wrong-chain and its label", async () => {
  for (const code of [4001, -32002]) {
    const s = stubWallet({ chainId: 1, switchError: { code } });
    const c = controller();
    c.setWallets([s.wallet]);
    await c.connect(s.wallet);
    expect(c.getState().phase).toBe("wrong-chain");
    await c.switchNetwork();
    expect(c.getState().phase).toBe("wrong-chain");
    expect(actionLabel(c.getState().phase, "Unichain Sepolia")).toBe("Switch to Unichain Sepolia");
    expect(c.getState().error).toBe(code === 4001 ? "Request cancelled in your wallet." : "A wallet request is already open. Check your wallet.");
  }
});

test("a successful switch re-verifies and reaches ready", async () => {
  const s = stubWallet({ chainId: 1 });
  const c = controller();
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  s.setChain(1301);
  await c.switchNetwork();
  expect(c.getState().phase).toBe("ready");
});

test("the wallet's chainChanged for the switch being verified starts no second verification", async () => {
  const s = stubWallet({ chainId: 1 });
  let release!: () => void;
  const opens: { account: Address }[] = [];
  let gated = false;
  const c = controller(memoryStorage(), opens, () => gated ? Promise.resolve() : new Promise<void>((r) => { gated = true; release = r; }));
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  s.setChain(1301);
  const switching = c.switchNetwork();
  await settle();
  expect(c.getState().phase).toBe("verifying");
  s.emit("chainChanged", "0x515");
  release();
  await switching;
  await settle();
  expect(c.getState().phase).toBe("ready");
  expect(opens.length).toBe(1);
  expect(s.calls.filter((m) => m === "eth_chainId").length).toBe(2);
});

test("a switch announced while the old chain was being verified still re-verifies", async () => {
  const s = stubWallet({ chainId: 1 });
  let release!: () => void;
  const c = controller(memoryStorage(), [], async () => {});
  c.setWallets([s.wallet]);
  // The first verification reads the old chain and is held until the wallet announces the switch.
  const original = s.wallet.provider.request;
  let held = true;
  s.wallet.provider.request = (async (args: { method: string }) => {
    const result = await original(args as never);
    if (args.method === "eth_chainId" && held) { held = false; await new Promise<void>((r) => { release = r; }); }
    return result;
  }) as typeof original;
  const connecting = c.connect(s.wallet);
  await settle(); await settle();
  expect(c.getState().phase).toBe("verifying");
  s.setChain(1301);
  s.emit("chainChanged", "0x515");
  release();
  await connecting;
  for (let i = 0; i < 5; i++) await settle();
  expect(c.getState().phase).toBe("ready");
});

test("a failed verification keeps the connected account in view", async () => {
  const s = stubWallet();
  const c = createSessionController({
    config,
    open: async () => { throw Object.assign(new RpcUnavailableError("Unichain Sepolia RPC is rate-limiting requests. Wait a few seconds, then retry."), { account: alice }); },
    switchNetwork: switchWalletNetwork,
  });
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  expect(c.getState().phase).toBe("rpc-error");
  expect(c.getState().account).toBe(alice);
  expect(c.getState().wallet).toBe(s.wallet);
});

test("restore with authorized accounts reaches ready without prompting, keyed by rdns across reloads", async () => {
  const storage = memoryStorage();
  const first = stubWallet();
  const c1 = controller(storage);
  c1.setWallets([first.wallet]);
  await c1.connect(first.wallet);
  expect(storage.data.get("vennor.wallet")).toBe("io.test.wallet");
  const reload = stubWallet();
  expect(reload.wallet.id).not.toBe(first.wallet.id);
  const c2 = controller(storage);
  c2.setWallets([reload.wallet]);
  await settle();
  expect(c2.getState().phase).toBe("ready");
  expect(reload.calls).not.toContain("eth_requestAccounts");
});

test("restore with no authorized account is silently disconnected", async () => {
  const storage = memoryStorage();
  storage.setItem("vennor.wallet", "io.test.wallet");
  const s = stubWallet({ accounts: [] });
  const c = controller(storage);
  c.setWallets([s.wallet]);
  await settle();
  expect(c.getState()).toMatchObject({ phase: "disconnected", error: "", notice: "", wallet: null });
});

test("restore after Disconnect stays disconnected and never touches the provider", async () => {
  const storage = memoryStorage();
  const s = stubWallet();
  const c1 = controller(storage);
  c1.setWallets([s.wallet]);
  await c1.connect(s.wallet);
  c1.disconnect();
  expect(c1.getState()).toMatchObject({ phase: "disconnected", notice: disconnectedNotice, session: null });
  expect(s.handlers.size).toBe(0);
  const reload = stubWallet();
  const c2 = controller(storage);
  c2.setWallets([reload.wallet]);
  await settle();
  expect(c2.getState().phase).toBe("disconnected");
  expect(reload.calls).toEqual([]);
  expect(reload.handlers.size).toBe(0);
  await c2.connect(reload.wallet);
  expect(storage.data.has("vennor.wallet.disconnected")).toBe(false);
});

test("an unchanged accountsChanged or chainChanged event does not re-verify", async () => {
  const opens: { account: Address }[] = [];
  const s = stubWallet();
  const c = controller(memoryStorage(), opens);
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  const calls = s.calls.length;
  s.emit("accountsChanged", [alice.toLowerCase()]);
  s.emit("chainChanged", "0x515");
  await settle();
  expect(opens.length).toBe(1);
  expect(s.calls.length).toBe(calls);
  expect(c.getState().phase).toBe("ready");
});

test("an account change keeps the old session inert, then reaches ready on the new account", async () => {
  let release = () => {};
  let hold = false;
  const gate = () => (hold ? new Promise<void>((r) => { release = r; }) : Promise.resolve());
  const s = stubWallet();
  const c = controller(memoryStorage(), [], gate);
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  const old = c.getState().session;
  hold = true;
  s.setAccounts([bob]);
  s.emit("accountsChanged", [bob]);
  await settle();
  expect(c.getState()).toMatchObject({ phase: "verifying", inert: true });
  expect(c.getState().session).toBe(old);
  release();
  await settle();
  expect(c.getState()).toMatchObject({ phase: "ready", inert: false, notice: "Account changed. The panel now shows the new account." });
  expect(c.getState().session?.account).toBe(bob);
});

test("an emptied account list disconnects without an error", async () => {
  const s = stubWallet();
  const c = controller();
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  s.emit("accountsChanged", []);
  expect(c.getState()).toMatchObject({ phase: "disconnected", session: null, error: "" });
});

test("a rejected connect returns to disconnected with the wallet's reason", async () => {
  const s = stubWallet();
  s.wallet.provider.request = (async () => { throw { code: 4001 }; }) as never;
  const c = controller();
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  expect(c.getState()).toMatchObject({ phase: "disconnected", error: "Request cancelled in your wallet." });
});

test("cancel abandons a pending prompt", async () => {
  const s = stubWallet();
  s.wallet.provider.request = (() => new Promise(() => {})) as never;
  const c = controller();
  c.setWallets([s.wallet]);
  void c.connect(s.wallet);
  expect(c.getState().phase).toBe("prompting");
  c.cancel();
  expect(c.getState().phase).toBe("disconnected");
});

test("a config change silently re-opens the current wallet", async () => {
  const opens: { account: Address }[] = [];
  const s = stubWallet();
  const c = controller(memoryStorage(), opens);
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  c.setConfig({ ...config });
  expect(opens.length).toBe(1);
  c.setConfig({ ...config, manifest: { chainId: 1301, vaults: [{ vault: alice }] } });
  await settle();
  expect(opens.length).toBe(2);
  expect(s.calls.filter((m) => m === "eth_requestAccounts").length).toBe(1);
});

test("a 1301 fork whose reads fail on the wallet's RPC asks for the loopback RPC", async () => {
  const s = stubWallet();
  const c = createSessionController({
    config: { ...config, publicNetwork: false, environment: "Local rehearsal" },
    open: async () => { throw new RpcUnavailableError("Local rehearsal RPC is not responding."); },
    switchNetwork: switchWalletNetwork,
  });
  c.setWallets([s.wallet]);
  await c.connect(s.wallet);
  expect(c.getState().phase).toBe("rpc-error");
  expect(c.getState().error).toBe("This deployment runs on a local fork. Select its loopback RPC in your wallet.");
});

test("labels follow the phase", () => {
  expect(actionLabel("no-wallet", "X")).toBe("Connect wallet");
  expect(actionLabel("prompting", "X")).toBe("Confirm in your wallet…");
  expect(actionLabel("verifying", "X")).toBe("Verifying deployment…");
  expect(actionLabel("rpc-error", "X")).toBe("Retry");
});

test("mobile deep links keep the page path and query", () => {
  const links = walletDeepLinks("https://usevennor.vercel.app/workspace?role=trader&vault=1");
  expect(links.map((l) => l.url)).toEqual([
    "https://metamask.app.link/dapp/usevennor.vercel.app/workspace?role=trader&vault=1",
    "https://go.cb-w.com/dapp?cb_url=https%3A%2F%2Fusevennor.vercel.app%2Fworkspace%3Frole%3Dtrader%26vault%3D1",
    "https://rnbwapp.com/dapp?url=https%3A%2F%2Fusevennor.vercel.app%2Fworkspace%3Frole%3Dtrader%26vault%3D1",
  ]);
});
