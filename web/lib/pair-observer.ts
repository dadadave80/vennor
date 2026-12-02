// Server-only public reads. The browser cannot select the RPC, the contracts or the calls.
import { createPublicClient, erc20Abi, formatUnits, http, type PublicClient } from "viem";
import { strategyVaultAbi, vennorHookAbi, type VerifiedDeployment, verifyDeployment } from "@vennor/sdk";
import { type WorkspaceDeployment, workspaceDeployment } from "./deployment";

export function readRpcUrl(chainId: number, configured = process.env.VENNOR_READ_RPC_URL) {
  if (configured) return configured;
  if (chainId === 1301) return "https://sepolia.unichain.org";
  if (chainId === 31337) return "http://127.0.0.1:8545";
  throw Error("Configure a read RPC for this deployment.");
}

export async function readPair(client: PublicClient, config: WorkspaceDeployment) {
  const verified = await verifyDeployment(client, config.manifest);
  if (!verified.ok) throw Error("Could not verify the configured deployment.");
  return readVerifiedPair(client, verified.value, config.environment, config.publicNetwork);
}

export async function readVerifiedPair(
  client: PublicClient,
  d: VerifiedDeployment,
  environment: string,
  publicNetwork: boolean,
) {
  const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
  const [block, mark, symbols, vaults] = await Promise.all([
    client.getBlock({ blockHash: pin.blockHash }),
    client.readContract({ ...pin, address: d.hook, abi: vennorHookAbi, functionName: "mark" }),
    Promise.all(
      d.currencies.map((address) =>
        client.readContract({ ...pin, address, abi: erc20Abi, functionName: "symbol" })
      ),
    ),
    Promise.all(d.vaults.map(async (v) => {
      const at = { ...pin, address: v.vault, abi: strategyVaultAbi } as const;
      const [phase, assets, supply, consentUntil, openable, paused, flow] = await Promise.all([
        client.readContract({ ...at, functionName: "phase" }),
        client.readContract({ ...at, functionName: "totalAssets" }),
        client.readContract({ ...at, functionName: "totalSupply" }),
        client.readContract({ ...at, functionName: "openConsentUntil" }),
        client.readContract({ ...at, functionName: "openable" }),
        client.readContract({ ...at, functionName: "managementPaused" }),
        client.readContract({ ...at, functionName: "flow" }),
      ]);
      const label = (["Setup", "Active", "Closed"] as const)[phase];
      if (!label) throw Error("Unrecognized vault phase.");
      return {
        address: v.vault,
        curator: v.curator,
        phase: label,
        depositClose: v.policy.depositClose,
        expiry: v.policy.expiry,
        assets: assets.map((amount, i) => formatUnits(amount, d.decimals[i]!)),
        supply: formatUnits(supply, 18),
        consentUntil,
        openable,
        paused,
        flowOpen: flow[0],
      };
    })),
  ]);
  const canonical = await client.getBlock({ blockNumber: d.blockNumber });
  if (canonical.hash !== pin.blockHash || block.number !== d.blockNumber) throw Error("Snapshot changed.");
  const now = block.timestamp;
  return {
    chainId: d.chainId,
    environment,
    publicNetwork,
    hook: d.hook,
    tradingOpen: mark[3],
    blockNumber: String(d.blockNumber),
    blockHash: pin.blockHash,
    timestamp: Number(now),
    symbols,
    vaults: vaults.map((v) => ({
      ...v,
      depositsOpen: v.phase === "Setup" && v.supply !== "0" && now < BigInt(v.depositClose),
      consentLive: v.consentUntil > 0 && BigInt(v.consentUntil) >= now,
      expired: now > BigInt(v.expiry),
    })),
  };
}
export type PairSnapshot = Awaited<ReturnType<typeof readPair>>;

export async function publicPairSnapshot() {
  const config = await workspaceDeployment();
  const client = createPublicClient({
    cacheTime: 0,
    transport: http(readRpcUrl(config.manifest.chainId), {
      batch: { batchSize: 16 },
      timeout: 9000,
      retryCount: 1,
      retryDelay: 350,
    }),
  });
  return readPair(client, config);
}
