import { expect, test } from "bun:test";
import { DeploymentMismatchError, openSession, RpcUnavailableError, walletMessage, WrongChainError } from "../lib/client";
import { workspaceDeployment } from "../lib/deployment";
import type { EIP1193Provider } from "viem";
test("an unrecognized wallet network cannot reach deployment reads or signing", async () => {
  const methods: string[] = [], config = await workspaceDeployment();
  const provider = {
    request: async ({ method }: { method: string }) => {
      methods.push(method);
      return method === "eth_accounts" ? [config.manifest.vaults[0].curator] : "0x1";
    },
  } as EIP1193Provider;
  const error = await openSession(provider, config, false).catch((e) => e);
  expect(error).toBeInstanceOf(WrongChainError);
  expect(error.message).toBe("Switch your wallet to Unichain Sepolia.");
  expect(methods).toEqual(["eth_accounts", "eth_chainId"]);
});

const block = (number: number) => ({
  number: "0x" + number.toString(16), hash: "0x" + number.toString(16).padStart(64, "0"), parentHash: "0x" + "0".repeat(64),
  timestamp: "0x1", transactions: [], logsBloom: null, nonce: null,
});
function chainProvider(config: Awaited<ReturnType<typeof workspaceDeployment>>, read: (method: string) => unknown) {
  return {
    request: async ({ method }: { method: string }) => {
      if (method === "eth_accounts") return [config.manifest.vaults[0].curator];
      if (method === "eth_chainId") return "0x515";
      return read(method);
    },
  } as EIP1193Provider;
}

test("an RPC that fails deployment reads raises RpcUnavailableError", async () => {
  const config = await workspaceDeployment();
  const error = await openSession(chainProvider(config, () => { throw Error("request timed out"); }), config, false).catch((e) => e);
  expect(error).toBeInstanceOf(RpcUnavailableError);
  expect(error.message).toBe("Unichain Sepolia RPC is not responding.");
  expect(error.account).toBe(config.manifest.vaults[0].curator);
}, 30_000);

test("a rate-limited RPC backs off once, says so, and is not hammered with retries", async () => {
  const config = await workspaceDeployment();
  let reads = 0;
  const notices: string[] = [];
  const provider = chainProvider(config, () => {
    reads++;
    throw Object.assign(Error("Your IP has exceeded its request rate limit"), { code: 429 });
  });
  const error = await openSession(provider, config, false, () => true, (n) => notices.push(n)).catch((e) => e);
  expect(error).toBeInstanceOf(RpcUnavailableError);
  expect(error.message).toBe("Unichain Sepolia RPC is rate-limiting requests. Wait a few seconds, then retry.");
  expect(notices).toEqual(["Unichain Sepolia RPC is rate-limiting requests; retrying…"]);
  // Two verifications of two block reads, each read tried at most three times with backoff.
  expect(reads).toBeLessThanOrEqual(12);
}, 30_000);

test("deployment reads go out through Multicall3 and runtime code is fetched once per provider", async () => {
  const config = await workspaceDeployment();
  const calls: { method: string; to?: string }[] = [];
  const provider = chainProvider(config, (method) => { throw Error("unexpected " + method); });
  const counting = { request: async (args: { method: string; params?: unknown[] }) => {
    const to = (args.params?.[0] as { to?: string } | undefined)?.to;
    calls.push({ method: args.method, ...(typeof to === "string" && { to: to.toLowerCase() }) });
    if (args.method === "eth_getBlockByHash") return block(5);
    if (args.method === "eth_getBlockByNumber") return block(10);
    if (args.method === "eth_getCode") return new Promise<unknown>((r) => setTimeout(() => r("0x6001"), 50));
    if (args.method === "eth_call") throw Object.assign(Error("execution reverted"), { code: 3 });
    return provider.request(args as never);
  } } as EIP1193Provider;
  for (let i = 0; i < 2; i++) await openSession(counting, config, false).catch(() => undefined);
  const multicall = "0xca11bde05977b3631167028862be2a173976ca11";
  const ethCalls = calls.filter((c) => c.method === "eth_call");
  expect(ethCalls.length).toBeGreaterThan(0);
  expect(ethCalls.every((c) => c.to === multicall)).toBe(true);
  // Dozens of contract reads per verification become at most a few multicalls.
  expect(ethCalls.length).toBeLessThanOrEqual(4);
  expect(calls.filter((c) => c.method === "eth_getCode").length).toBe(Object.keys(config.manifest.runtimeCodeHashes).length);
}, 30_000);

test("a deployment read that fails once is retried before the session gives up", async () => {
  const config = await workspaceDeployment();
  let calls = 0;
  const provider = chainProvider(config, (method) => {
    calls++;
    if (method === "eth_getBlockByHash") return block(10);
    if (method === "eth_getBlockByNumber") return block(5);
    throw Error("unexpected " + method);
  });
  const flaky = { request: async (args: { method: string }) => {
    if (args.method === "eth_getBlockByHash" && calls === 0) { calls++; throw Error("rate limited"); }
    return provider.request(args as never);
  } } as EIP1193Provider;
  // The read recovers on retry and reaches the real verification, which here finds a mismatched chain.
  expect(await openSession(flaky, config, false).catch((e) => e)).toBeInstanceOf(DeploymentMismatchError);
}, 20_000);

test("a chain whose blocks contradict the manifest raises DeploymentMismatchError", async () => {
  const config = await workspaceDeployment();
  const provider = chainProvider(config, (method) => {
    if (method === "eth_getBlockByHash") return block(10);
    if (method === "eth_getBlockByNumber") return block(5);
    throw Error("unexpected " + method);
  });
  const error = await openSession(provider, config, false).catch((e) => e);
  expect(error).toBeInstanceOf(DeploymentMismatchError);
  expect(error.message).toBe("This wallet's network doesn't match the deployment. Reconnect.");
  expect(error.path).toBe("blockHash");
});
test("wallet rejection retains its meaning through wrapped provider errors", () => {
  expect(walletMessage({ cause: { cause: { code: 4001 } } })).toBe("Request cancelled in your wallet.");
  expect(walletMessage(new Error("Invalid deployment"))).toBe("Invalid deployment");
});

test("settlement, flow and exit sends carry the SDK margin over a fresh estimate of the same call", async () => {
  const { sendWithMargin } = await import("../lib/client");
  const { withGasMargin } = await import("@vennor/sdk");
  const tx = {
    account: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    chain: null,
    to: "0x2269B97D8d3213308c995736E5B159294358C413",
    data: "0xb8f7a665",
  } as const;
  const estimated: unknown[] = [], sent: unknown[] = [];
  const hash = await sendWithMargin(
    { estimateGas: async (args: unknown) => (estimated.push(args), 905_691n) } as never,
    { sendTransaction: async (args: unknown) => (sent.push(args), "0x01") } as never,
    tx,
  );
  expect(hash).toBe("0x01");
  expect(estimated).toEqual([{ account: tx.account, to: tx.to, data: tx.data }]);
  expect(sent).toEqual([{ ...tx, gas: withGasMargin(905_691n) }]);
  expect(withGasMargin(905_691n)).toBeGreaterThan(907_055n);
});
