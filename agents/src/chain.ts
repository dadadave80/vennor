import { type Abi, decodeFunctionResult, encodeFunctionData, type Hex, maxUint256, type PublicClient } from "viem";
import {
  type Address,
  type BlockRef,
  type Evidence,
  type Hash,
  hashFlowIntent,
  hashIntent,
  type Intent,
  pairClearinghouseAbi,
  previewIntent,
  simulateSettlement,
  strategyVaultAbi,
  toRuntimeIntent,
  vennorHookAbi,
  type VerifiedDeployment,
  verifyCuratorSignature,
  verifyDeployment,
} from "@vennor/sdk";
import { hashRecord } from "./hash";
import type { VaultSnapshot } from "./manager";
import type { PrimaryType, SignerChain } from "./signer";
import { abi, code } from "./preflight.generated";

export { verifyCuratorSignature } from "@vennor/sdk";

const openedAtAbi = (vennorHookAbi as Abi).filter((item) => item.type === "function" && item.name === "openedAt");
/**
 * The second the hook opened trading (spec Amendment 4.1), read at `blockHash`. On a hook-referenced pair a
 * FlowIntent rests only when its `validAfter` is later than this. Returns null while the generated hook ABI has
 * no `openedAt`, which is the case before the round 4 contracts land.
 */
export async function readOpenedAt(client: PublicClient, hook: Address, blockHash: Hash): Promise<bigint | null> {
  if (!openedAtAbi.length) return null;
  const value = await client.readContract({
    address: hook,
    abi: openedAtAbi,
    functionName: "openedAt",
    blockHash,
    requireCanonical: true,
  });
  return BigInt(value as number | bigint);
}

/** The limit the clearinghouse passes to the vault's openFlow: the signed rate, rounded against the vault. */
export function signedLimitWad(intent: Intent): bigint {
  const wad = 10n ** 18n, sell = BigInt(intent.sellAmount), buy = BigInt(intent.minBuyAmount);
  if (sell === 0n) throw Error("flow-needs-sell-amount");
  if (intent.sellToken0) return (buy * wad + sell - 1n) / sell;
  return buy === 0n ? maxUint256 : sell * wad / buy;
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

  async observe(d: VerifiedDeployment, vault: Address) {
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
    const openedAt = d.oracle.toLowerCase() === d.hook.toLowerCase()
      ? await readOpenedAt(this.client, d.hook, d.verifiedBlockHash)
      : null;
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
      ...(openedAt === null ? {} : { openedAt: String(openedAt) }),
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

  async read(intent: Intent, primaryType: PrimaryType = "Intent") {
    const d = await this.deployment();
    const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
    const [state, preview, nonceUsed, flow, flowDigest, openedAt] = await Promise.all([
      this.observe(d, intent.vault),
      previewIntent(this.client, d, intent),
      this.client.readContract({
        address: d.clearinghouse,
        abi: pairClearinghouseAbi,
        functionName: "nonceUsed",
        args: [intent.vault, BigInt(intent.nonce)],
        ...pin,
      }),
      this.client.readContract({ address: intent.vault, abi: strategyVaultAbi, functionName: "flow", ...pin }),
      primaryType === "FlowIntent"
        ? this.client.readContract({
          address: d.clearinghouse,
          abi: pairClearinghouseAbi,
          functionName: "hashFlowIntent",
          args: [toRuntimeIntent(intent)],
          ...pin,
        })
        : null,
      readOpenedAt(this.client, d.hook, d.verifiedBlockHash),
    ]);
    return {
      ...state,
      onchainDigest: flowDigest ?? preview.digest,
      nonceUsed,
      flow: { open: flow[0], id: flow[5] },
      openedAt,
    };
  }

  /** eth_call does not check the sender, so the vault's openFlow runs here as its clearinghouse calls it. */
  async preflightFlow(intent: Intent, snapshot: VaultSnapshot) {
    const market = snapshot.market;
    const flowId = hashFlowIntent(intent, {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(market.block.chainId),
      verifyingContract: market.clearinghouse,
    });
    const result = await this.client.call({
      account: market.clearinghouse,
      to: intent.vault,
      blockHash: market.block.hash,
      requireCanonical: true,
      data: encodeFunctionData({
        abi: strategyVaultAbi,
        functionName: "openFlow",
        args: [
          flowId,
          BigInt(intent.positionEpoch),
          intent.sellToken0,
          BigInt(intent.sellAmount),
          signedLimitWad(intent),
          BigInt(intent.deadline),
        ],
      }),
    });
    if (!result.data) throw Error("missing-flow-preview");
    const price = decodeFunctionResult({ abi: strategyVaultAbi, functionName: "openFlow", data: result.data });
    return { blockHash: market.block.hash, priceWad: String(price) };
  }

  async simulateOpenFlow(intent: Intent, signature: Hex) {
    const d = await this.deployment();
    const v = d.vaults.find((item) => item.vault.toLowerCase() === intent.vault.toLowerCase());
    if (!v) throw Error("unregistered-vault");
    const result = await simulateSettlement(this.client, d, { mode: "flow-open", leg: { intent, signature } }, v.curator);
    if (!result.ok) {
      const [error] = result.errors;
      return { ok: false as const, reason: error?.reason ?? error?.detail ?? error?.code ?? "simulation-failed" };
    }
    if (!result.value.flowId) return { ok: false as const, reason: "missing-flow-id" };
    return { ok: true as const, flowId: result.value.flowId };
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
