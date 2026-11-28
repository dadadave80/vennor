import { hashTypedData, type PublicClient } from "viem";
import { pairClearinghouseAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";
import { intentTypedData, validateIntentWire } from "./intent";
import { settlementAmounts } from "./units";

/** Review the exact signed limits at a verified block. Custody authorization and fill selection are separate. */
export async function previewIntent(client: PublicClient, deployment: VerifiedDeployment, input: unknown) {
  const validated = validateIntentWire(input);
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  const typedData = intentTypedData(validated.value, deployment.domain);
  const intent = typedData.message;
  const vault = deployment.vaults.find((v) => v.vault.toLowerCase() === intent.vault.toLowerCase());
  if (
    !vault || vault.policyHash.toLowerCase() !== intent.policyHash.toLowerCase() ||
    deployment.poolId.toLowerCase() !== intent.poolId.toLowerCase()
  ) throw new Error("Intent deployment mismatch");
  const digest = hashTypedData(typedData);
  const [chainId, onchain] = await Promise.all([
    client.getChainId(),
    client.readContract({
      address: deployment.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "hashIntent",
      args: [intent],
      blockNumber: deployment.blockNumber,
    }),
  ]);
  const block = await client.getBlock({ blockNumber: deployment.blockNumber });
  if (chainId !== deployment.chainId || onchain !== digest || block.hash !== deployment.verifiedBlockHash) {
    throw new Error("Signing domain, snapshot or onchain intent digest mismatch");
  }
  return {
    digest,
    typedData,
    curator: vault.curator,
    blockHash: block.hash,
    currencies: deployment.currencies,
    decimals: deployment.decimals,
    executionModes: ["paired", "single"] as const,
    atSignedLimits: settlementAmounts(
      intent.sellToken0,
      intent.sellAmount,
      intent.minBuyAmount,
      intent.maxExplicitFeeQuote,
    ),
  };
}
