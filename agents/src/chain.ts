import {
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  parseAbi,
  type PublicClient,
  recoverAddress,
} from "viem";
import {
  type Address,
  type BlockRef,
  type Evidence,
  type Hash,
  hashIntent,
  type Intent,
  pairClearinghouseAbi,
  previewIntent,
  strategyVaultAbi,
  type VerifiedDeployment,
  verifyDeployment,
} from "@vennor/sdk";
import { hashRecord } from "./hash";
import type { VaultSnapshot } from "./manager";
import type { SignerChain } from "./signer";
import { abi, code } from "./preflight.generated";

const erc1271 = parseAbi([
  "function isValidSignature(bytes32 digest, bytes signature) view returns (bytes4)",
]);
const magicWord = "0x1626ba7e" + "00".repeat(28);
const halfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** Match the clearinghouse's pinned OpenZeppelin ECDSA and ERC-1271 encodings. */
export async function verifyCuratorSignature(
  client: PublicClient,
  clearinghouse: Address,
  curator: Address,
  digest: Hash,
  signature: Hex,
  block: BlockRef,
): Promise<boolean> {
  if (BigInt(await client.getChainId()) !== BigInt(block.chainId)) return false;
  const pin = { blockHash: block.hash, requireCanonical: true } as const;
  const canonical = await client.getBlock({ blockNumber: BigInt(block.number) });
  if (canonical.hash !== block.hash) return false;
  if (/^0x[0-9a-f]{128}1[bc]$/i.test(signature) && BigInt("0x" + signature.slice(66, 130)) <= halfOrder) {
    try {
      if ((await recoverAddress({ hash: digest, signature })).toLowerCase() === curator.toLowerCase()) {
        return true;
      }
    } catch { /* A contract wallet may use another signature representation. */ }
  }
  try {
    const answer = await client.call({
      ...pin,
      account: clearinghouse,
      to: curator,
      data: encodeFunctionData({ abi: erc1271, functionName: "isValidSignature", args: [digest, signature] }),
    });
    return answer.data?.slice(0, 66).toLowerCase() === magicWord;
  } catch {
    return false;
  }
}

/** The manifest and evidence classification are operator-selected inputs to this read-only adapter. */
export class VaultReader implements SignerChain {
  private readonly manifest: unknown;
  constructor(
    private readonly client: PublicClient,
    manifest: unknown,
    private readonly evidence: Pick<Evidence, "input" | "execution">,
  ) {
    this.manifest = structuredClone(manifest);
  }

  private async deployment() {
    const selected = await verifyDeployment(this.client, this.manifest);
    if (!selected.ok) throw new Error(JSON.stringify(selected.errors));
    return selected.value;
  }

  private async observe(d: VerifiedDeployment, vault: Address) {
    const v = d.vaults.find((item) => item.vault.toLowerCase() === vault.toLowerCase());
    if (!v) throw Error("unregistered-vault");
    const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
    const read = { address: v.vault, abi: strategyVaultAbi, ...pin } as const;
    const [block, phase, paused, epoch, budget, last, position, assets, quote] = await Promise.all([
      this.client.getBlock({ blockHash: d.verifiedBlockHash }),
      this.client.readContract({ ...read, functionName: "phase" }),
      this.client.readContract({ ...read, functionName: "managementPaused" }),
      this.client.readContract({ ...read, functionName: "positionEpoch" }),
      this.client.readContract({ ...read, functionName: "remainingBudgetQuote" }),
      this.client.readContract({ ...read, functionName: "lastRebalanceAt" }),
      this.client.readContract({ ...read, functionName: "position" }),
      this.client.readContract({ ...read, functionName: "totalAssets" }),
      this.client.call({
        ...pin,
        code,
        data: encodeFunctionData({ abi, functionName: "observe", args: [v.vault] }),
      }),
    ]);
    if (!quote.data) throw Error("missing-native-observation");
    const [, spotTick, price, tick, time] = decodeFunctionResult({
      abi,
      functionName: "observe",
      data: quote.data,
    });
    const phaseName = (["Setup", "Active", "Closed"] as const)[phase];
    if (!phaseName) throw Error("invalid-vault-phase");
    const snapshot = {
      ...this.evidence,
      market: {
        block: {
          chainId: String(d.chainId),
          number: String(d.blockNumber),
          hash: d.verifiedBlockHash,
          timestamp: String(block.timestamp),
        },
        poolId: d.poolId,
        clearinghouse: d.clearinghouse,
        currency0: { address: d.currencies[0], decimals: d.decimals[0] },
        currency1: { address: d.currencies[1], decimals: d.decimals[1] },
        staticFee: d.fee,
        tickSpacing: d.tickSpacing,
        hook: d.hook,
        oracle: d.oracle,
        priceWad: String(price),
        referenceTick: tick,
        oracleUpdatedAt: String(time),
        domainName: d.domain.name,
        domainVersion: d.domain.version,
      },
      vault: v.vault,
      curator: v.curator,
      policy: v.policy,
      policyHash: v.policyHash,
      positionEpoch: String(epoch),
      phase: phaseName,
      managementPaused: paused,
      remainingBudgetQuote: String(budget),
      lastRebalanceAt: String(last),
      position: { lower: position.lower, upper: position.upper, liquidity: String(position.liquidity) },
      assets: { token0: String(assets[0]), token1: String(assets[1]) },
    };
    const source = {
      pathOrUri: `vennor://${d.chainId}/${d.verifiedBlockHash}/${v.vault}`,
      sha256: hashRecord(snapshot).slice(2),
    };
    return { snapshot: { ...snapshot, source }, spotTick };
  }

  async snapshot(vault: Address): Promise<VaultSnapshot> {
    return (await this.observe(await this.deployment(), vault)).snapshot;
  }

  async read(intent: Intent) {
    const d = await this.deployment();
    const [state, preview, nonceUsed] = await Promise.all([
      this.observe(d, intent.vault),
      previewIntent(this.client, d, intent),
      this.client.readContract({
        address: d.clearinghouse,
        abi: pairClearinghouseAbi,
        functionName: "nonceUsed",
        args: [intent.vault, BigInt(intent.nonce)],
        blockHash: d.verifiedBlockHash,
        requireCanonical: true,
      }),
    ]);
    return { ...state, onchainDigest: preview.digest, nonceUsed };
  }

  async preflight(intent: Intent, snapshot: VaultSnapshot) {
    const market = snapshot.market;
    const result = await this.client.call({
      blockHash: market.block.hash,
      requireCanonical: true,
      code,
      data: encodeFunctionData({
        abi,
        functionName: "preview",
        args: [
          intent.vault,
          intent.lower,
          intent.upper,
          intent.sellToken0,
          BigInt(intent.sellAmount),
          BigInt(intent.minBuyAmount),
          BigInt(intent.maxExplicitFeeQuote),
        ],
      }),
    });
    if (!result.data) throw Error("missing-native-preview");
    const r = decodeFunctionResult({ abi, functionName: "preview", data: result.data });
    const digest = hashIntent(intent, {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(market.block.chainId),
      verifyingContract: market.clearinghouse,
    });
    return {
      blockHash: market.block.hash,
      digest,
      sold: intent.sellAmount,
      boughtGross: intent.minBuyAmount,
      feeQuote: intent.maxExplicitFeeQuote,
      chargedCostQuote: String(r.charged),
      liquidity: String(r.liquidity),
      assetsAfter: { token0: String(r.assets0), token1: String(r.assets1) },
      idleAfter: { token0: String(r.idle0), token1: String(r.idle1) },
    };
  }

  async verifySignature(curator: Address, digest: Hash, signature: Hex, block: BlockRef) {
    const d = await this.deployment();
    return verifyCuratorSignature(this.client, d.clearinghouse, curator, digest, signature, block);
  }
}
