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
