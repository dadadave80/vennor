import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  type EIP1193Parameters,
  type EIP1193Provider,
  type EIP1474Methods,
  getAddress,
  type Hash,
  type Hex,
  isAddress,
  type PublicClient,
  type WalletClient,
} from "viem";
import { type Address, type VerifiedDeployment, verifyDeployment, withGasMargin } from "@vennor/sdk";
import type { WorkspaceDeployment } from "./deployment";

export type WorkspaceSession = {
  client: PublicClient;
  wallet: WalletClient;
  account: Address;
  deployment: VerifiedDeployment;
};
export type JourneyProps = WorkspaceSession & { vault: Address; onTransaction: (hash: Hash) => void };
export function walletMessage(error: unknown): string {
  let e = error;
  for (let i = 0; i < 8 && e && typeof e === "object"; i++) {
    if (("code" in e && e.code === 4001) || ("name" in e && e.name === "UserRejectedRequestError")) {
      return "Request cancelled.";
    }
    e = "cause" in e ? e.cause : null;
  }
  return error instanceof Error ? error.message : "The wallet request failed.";
}
export async function openSession(
  provider: EIP1193Provider,
  config: WorkspaceDeployment,
  prompt: boolean,
  active: () => boolean = () => true,
): Promise<WorkspaceSession> {
  const accounts = await provider.request({ method: prompt ? "eth_requestAccounts" : "eth_accounts" });
  if (!accounts[0] || !isAddress(accounts[0])) throw Error("No wallet account is connected.");
  const account = getAddress(accounts[0]), id = config.manifest.chainId;
  const raw = await provider.request({ method: "eth_chainId" });
  if (BigInt(raw) !== BigInt(id)) throw Error("Switch to chain " + id + ".");
  const client = createPublicClient({
    transport: custom(provider, { retryCount: 0 }),
    cacheTime: 0,
    pollingInterval: 1200,
  });
  const result = await verifyDeployment(client, config.manifest);
  if (!result.ok) {
    throw Error(
      "Deployment verification failed at " + result.errors[0].path +
        ". Check the RPC and deployment manifest.",
    );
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
  const chain = defineChain({
    id,
    name: "Chain " + id,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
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
