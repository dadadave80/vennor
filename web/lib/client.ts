import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  type EIP1193Parameters,
  type EIP1193Provider,
  type EIP1474Methods,
  getAddress,
  type Hash,
  http,
  type Hex,
  isAddress,
  type PublicClient,
  type WalletClient,
} from "viem";
import { type Address, type VerifiedDeployment, verifyDeployment, withGasMargin } from "@vennor/sdk";
import type { WorkspaceDeployment } from "./deployment";
import { forkChain, publicChain } from "./chain";
import { friendlyError, isRateLimit, isUnreachable } from "./errors";

export type WorkspaceSession = {
  client: PublicClient;
  wallet: WalletClient;
  account: Address;
  deployment: VerifiedDeployment;
};
export type JourneyProps = WorkspaceSession & { vault: Address; onTransaction: (hash: Hash, label?: string) => void };
export function walletMessage(error: unknown): string {
  return friendlyError(error).message;
}
export class WrongChainError extends Error {
  override name = "WrongChainError";
}
export class RpcUnavailableError extends Error {
  override name = "RpcUnavailableError";
  /** The connected account, known before the deployment reads failed. */
  account?: Address;
}
export class DeploymentMismatchError extends Error {
  override name = "DeploymentMismatchError";
  constructor(readonly path: string) {
    super("This wallet's network doesn't match the deployment. Reconnect.");
  }
}
export class NoAccountError extends Error {
  override name = "NoAccountError";
}
const browserRpc = process.env.NEXT_PUBLIC_UNICHAIN_SEPOLIA_RPC_URL;
const verifyTimeoutMs = 15_000;
const rateLimitBackoffMs = 4_000;
/** Each read is tried up to three times, waiting 400 ms then 800 ms (twice that after a rate limit). Writes never retry. */
const readAttempts = 3, readBackoffMs = 400;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A revert anywhere in the error: EIP-1474 code 3 or revert data, as wallets nest it inside -32603. */
function reverted(e: unknown) {
  for (let n = e, depth = 0; n && typeof n === "object" && depth < 6; depth++) {
    const node = n as { code?: unknown; data?: unknown; cause?: unknown };
    if (node.code === 3 || (typeof node.data === "string" && /^0x[0-9a-f]{8,}$/i.test(node.data))) return true;
    n = node.data && typeof node.data === "object" ? node.data : node.cause;
  }
  return false;
}
/** A read worth repeating: a rate limit, a dropped connection or an internal RPC error. A revert or bad input is not. */
export function transientRead(e: unknown) {
  if (reverted(e)) return false;
  if (isRateLimit(e) || isUnreachable(e)) return true;
  const n = (e && typeof e === "object" ? e : {}) as { code?: unknown; message?: unknown };
  return [-32603, -32002, -1].includes(n.code as number) ||
    (typeof n.message === "string" && /fetch failed|failed to fetch|timed? ?out|network ?error|ECONNRESET|socket hang up/i.test(n.message));
}

/**
 * Runtime code never changes at a verified address, so each wallet provider fetches it once per deployment anchor.
 * Re-verifying after a network switch, an account change or a retry then reads no code again.
 */
const codeCache = new WeakMap<object, Map<string, Promise<unknown>>>();

export async function openSession(
  provider: EIP1193Provider,
  config: WorkspaceDeployment,
  prompt: boolean,
  active: () => boolean = () => true,
  notify: (notice: string) => void = () => {},
): Promise<WorkspaceSession> {
  const accounts = await provider.request({ method: prompt ? "eth_requestAccounts" : "eth_accounts" });
  if (!accounts[0] || !isAddress(accounts[0])) throw new NoAccountError("No wallet account is connected.");
  const account = getAddress(accounts[0]), id = config.manifest.chainId;
  const network = config.publicNetwork ? "Unichain Sepolia" : config.environment;
  const raw = await provider.request({ method: "eth_chainId" });
  if (BigInt(raw) !== BigInt(id)) throw new WrongChainError("Switch your wallet to " + network + ".");
  // A wallet's RPC can't batch JSON-RPC, so the deployment's contract reads go out as a few Multicall3 calls, runtime
  // code is fetched once per provider, and each read retries with backoff. A rate limit is remembered so the whole
  // verification backs off once more before the user sees Retry. A configured browser RPC is tried first, with
  // JSON-RPC batching. The guarded write transport below never retries.
  let limited = false;
  let codes = codeCache.get(provider);
  if (!codes) codeCache.set(provider, codes = new Map());
  const send = async (args: EIP1193Parameters<EIP1474Methods>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await provider.request(args);
      } catch (e) {
        const limit = isRateLimit(e);
        if (limit) limited = true;
        if (attempt >= readAttempts || !transientRead(e)) throw e;
        await sleep(readBackoffMs * 2 ** (attempt - 1) * (limit ? 2 : 1));
      }
    }
  };
  const watched = {
    request: (args: EIP1193Parameters<EIP1474Methods>) => {
      if (args.method !== "eth_getCode") return send(args);
      const key = config.manifest.blockHash + ":" + String((args.params as unknown[] | undefined)?.[0]).toLowerCase();
      let code = codes.get(key);
      if (!code) {
        code = send(args).then((value) => {
          if (typeof value !== "string" || value === "0x") codes.delete(key);
          return value;
        }, (e) => {
          codes.delete(key);
          throw e;
        });
        codes.set(key, code);
      }
      return code;
    },
  };
  const walletReads = custom(watched as EIP1193Provider, { retryCount: 0 });
  const client = createPublicClient({
    chain: config.publicNetwork ? publicChain : forkChain(id),
    transport: config.publicNetwork && browserRpc
      ? fallback([http(browserRpc, { batch: { batchSize: 32 }, retryCount: 2, retryDelay: readBackoffMs }), walletReads])
      : walletReads,
    batch: { multicall: { batchSize: 4096 } },
    cacheTime: 0,
    pollingInterval: 1200,
  }) as PublicClient;
  const unavailable = () => Object.assign(new RpcUnavailableError(limited
    ? network + " RPC is rate-limiting requests. Wait a few seconds, then retry."
    : network + " RPC is not responding."), { account });
  const verify = () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      verifyDeployment(client, config.manifest),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), verifyTimeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  };
  // A slow or rate-limited read gets one automatic second attempt before the user sees Retry.
  let result = await verify().catch(() => null);
  if (!result || (!result.ok && result.errors[0].code === "deployment-read-failed")) {
    if (!active()) throw unavailable();
    if (limited) {
      notify(network + " RPC is rate-limiting requests; retrying…");
      await new Promise((resolve) => setTimeout(resolve, rateLimitBackoffMs));
      if (!active()) throw unavailable();
      limited = false;
    }
    result = await verify().catch((e) => {
      if (e instanceof RpcUnavailableError) throw unavailable();
      throw e;
    });
  }
  if (!result.ok) {
    const [first] = result.errors;
    if (first.code === "deployment-read-failed") throw unavailable();
    throw new DeploymentMismatchError(first.path);
  }
  const check = async () => {
    const [current, chain] = await Promise.all([
      provider.request({ method: "eth_accounts" }),
      provider.request({ method: "eth_chainId" }),
    ]);
    if (!active() || current[0]?.toLowerCase() !== account.toLowerCase() || BigInt(chain) !== BigInt(id)) {
      throw Error("Wallet account or network changed. Reconnect and review again.");
    }
  };
  await check();
  const guarded = {
    request: async (args: EIP1193Parameters<EIP1474Methods>) => {
      if (
        ["eth_sendTransaction", "eth_signTypedData_v4", "personal_sign", "eth_sign"].includes(args.method)
      ) await check();
      return provider.request(args);
    },
  };
  const chain = config.publicNetwork ? publicChain : forkChain(id);
  const wallet = createWalletClient({ account, chain, transport: custom(guarded, { retryCount: 0 }) });
  return { account, client, wallet: wallet as WalletClient, deployment: result.value };
}

export async function currentDeployment(c: PublicClient, d: VerifiedDeployment) {
  const [chain, original, head] = await Promise.all([
    c.getChainId(),
    c.getBlock({ blockNumber: d.blockNumber }),
    c.getBlock({ blockTag: "latest" }),
  ]);
  if (chain !== d.chainId || original.hash !== d.verifiedBlockHash || head.number < original.number) {
    throw Error("The verified chain changed. Reconnect and verify the deployment.");
  }
  return { ...d, blockNumber: head.number, verifiedBlockHash: head.hash };
}

/** Sends a settlement, flow or exit call at a fresh estimate plus the SDK's shared margin. */
export async function sendWithMargin(
  c: Pick<PublicClient, "estimateGas">,
  w: Pick<WalletClient, "sendTransaction">,
  tx: { account: Address; chain: WalletClient["chain"] | null; to: Address; data: Hex },
) {
  const gas = withGasMargin(await c.estimateGas({ account: tx.account, to: tx.to, data: tx.data }));
  return w.sendTransaction({ ...tx, gas });
}

export function referenceLabel(m: { referenceSource: "external" | "hook" }) {
  return m.referenceSource === "hook" ? "Pool hook" : "External oracle";
}
