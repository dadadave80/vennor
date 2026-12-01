import { expect, test } from "bun:test";
import type { PublicClient } from "viem";
import manifest from "../../deployments/31337/seeded-pair.json";
import { validateDeploymentManifest, type VerifiedDeployment } from "../src/deployment";
import { hashIntent, type Intent } from "../src/intent";
import { previewIntent } from "../src/preview";

test("preview binds the deployment, snapshot and onchain digest before displaying signed limits", async () => {
  const parsed = validateDeploymentManifest(manifest);
  if (!parsed.ok) throw Error(JSON.stringify(parsed.errors));
  const m = parsed.value;
  const selected: VerifiedDeployment = {
    ...m,
    blockNumber: 10n,
    verifiedBlockHash: m.blockHash,
    domain: {
      name: "VennorClearinghouse",
      version: "1",
      chainId: BigInt(m.chainId),
      verifyingContract: m.clearinghouse,
    },
  };
  const intent: Intent = {
    vault: m.vaults[0].vault,
    policyHash: m.vaults[0].policyHash,
    poolId: m.poolId,
    positionEpoch: "1",
    nonce: "1",
    validAfter: "1",
    deadline: "2",
    lower: -240,
    upper: 240,
    sellToken0: false,
    sellAmount: "10",
    minBuyAmount: "20",
    minLiquidity: "1",
    maxActionCostQuote: "3",
    maxExplicitFeeQuote: "2",
    minPriceWad: "1",
    maxPriceWad: "2",
  };
  const digest = hashIntent(intent, selected.domain);
  const client = {
    readContract: async ({ blockNumber }: { blockNumber: bigint }) => {
      expect(blockNumber).toBe(10n);
      return digest;
    },
    getChainId: async () => m.chainId,
    getBlock: async () => ({ hash: m.blockHash }),
  };
  const read = (input: unknown, rpc = client) =>
    previewIntent(rpc as unknown as PublicClient, selected, input);
  const preview = await read(intent);
  expect(preview.digest).toBe(digest);
  expect(preview.typedData.message.nonce).toBe(1n);
  expect(preview.atSignedLimits.delta1).toBe(-12n);
  expect(preview.executionModes).toEqual(["paired", "single"]);
  for (
    const changed of [{ vault: m.factory }, { poolId: m.blockHash }, { policyHash: m.blockHash }, {
      nonce: "2",
    }, { extras: true }]
  ) {
    await expect(read({ ...intent, ...changed })).rejects.toThrow();
  }
  await expect(read(intent, { ...client, getChainId: async () => m.chainId + 1 })).rejects.toThrow();
  await expect(read(intent, { ...client, getBlock: async () => ({ hash: selected.poolId }) })).rejects
    .toThrow();
});

import { hashFlowIntent } from "../src/intent";
import { previewFlow } from "../src/preview";

test("previewFlow binds the FlowIntent digest at the pinned block and its remaining size moves with fills", async () => {
  const parsed = validateDeploymentManifest(manifest);
  if (!parsed.ok) throw Error(JSON.stringify(parsed.errors));
  const m = parsed.value;
  const pinned = (blockNumber: bigint, hash: `0x${string}`): VerifiedDeployment => ({
    ...m,
    blockNumber,
    verifiedBlockHash: hash,
    domain: { name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse },
  });
  const first = pinned(10n, m.blockHash), second = pinned(11n, m.poolId);
  const intent: Intent = {
    vault: m.vaults[0].vault,
    policyHash: m.vaults[0].policyHash,
    poolId: m.poolId,
    positionEpoch: "1",
    nonce: "1",
    validAfter: "1",
    deadline: "2",
    lower: -240,
    upper: 240,
    sellToken0: true,
    sellAmount: "10",
    minBuyAmount: "20",
    minLiquidity: "1",
    maxActionCostQuote: "3",
    maxExplicitFeeQuote: "2",
    minPriceWad: "1",
    maxPriceWad: "2",
  };
  const digest = hashFlowIntent(intent, first.domain);
  const sellId = BigInt(m.currencies[0]);
  const client = (allowance: Record<string, bigint>, onchain = digest, open = true) => ({
    getChainId: async () => m.chainId,
    readContract: async (r: { functionName: string; args?: readonly unknown[]; blockHash: string; requireCanonical: boolean }) => {
      expect(r.requireCanonical).toBe(true);
      switch (r.functionName) {
        case "hashFlowIntent":
          return onchain;
        case "nonceUsed":
          return open;
        case "mark":
          return [0, 1, 1, true];
        case "vaults":
          return r.args?.[0] === 0n ? m.vaults[0].vault : m.vaults[1].vault;
        case "orders":
          return [open, true, 2n, 1n];
        case "flow":
          return [open, true, 2n, open ? 10n : 0n, 1n, open ? digest : "0x" + "00".repeat(32)];
        case "sessionFlow":
          return ["0x" + "00".repeat(32), 0n, 0n];
        case "managementPaused":
          return false;
        case "balanceOf":
          return r.args?.[1] === sellId ? allowance[r.blockHash]! : 0n;
        case "allowance":
          return r.args?.[2] === sellId ? allowance[r.blockHash]! : 0n;
      }
      throw Error(r.functionName);
    },
  }) as unknown as PublicClient;
  const fills = { [m.blockHash]: 10n, [m.poolId]: 7n };
  const before = await previewFlow(client(fills), first, intent);
  expect(before.digest).toBe(digest);
  expect(before.typedData.primaryType).toBe("FlowIntent");
  expect(before.asOf).toEqual({ number: 10n, hash: m.blockHash });
  expect(before.flow).toMatchObject({ status: "open", open: true, sold: 0n, remaining: 10n, bought: null });
  const after = await previewFlow(client(fills), second, intent);
  expect(after.asOf).toEqual({ number: 11n, hash: m.poolId });
  expect(after.flow).toMatchObject({ status: "open", sold: 3n, remaining: 7n });
  const unopened = await previewFlow(client(fills, digest, false), first, intent);
  expect(unopened.flow).toMatchObject({ status: "unopened", open: false, sold: 0n, bought: 0n, remaining: 10n });
  await expect(previewFlow(client(fills, m.poolId), first, intent)).rejects.toThrow();
  await expect(previewFlow(client(fills), first, { ...intent, vault: m.factory })).rejects.toThrow();
});
