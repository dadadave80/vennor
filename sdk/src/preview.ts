import { hashTypedData, type PublicClient } from "viem";
import { pairClearinghouseAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";
import { readFlowState } from "./flow";
import { flowIntentTypedData, intentTypedData, validateIntentWire } from "./intent";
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

/**
 * Review a FlowIntent at the deployment's verified block. Fills change it, so it holds only for `asOf`:
 * recompute it on every new verified head.
 * - `unopened`: the nonce is free and no flow is open on the vault.
 * - `open`: this intent's flow rests; `sold` is read from the hook allowance, null while a pause holds it.
 * - `foreign`: another flow is open on the vault, so this one cannot open until it ends.
 * - `spent`: the nonce is used and this flow is not open.
 * `bought` has no source in pinned state while the flow is open; `readFlow` sums it from fills.
 */
export async function previewFlow(client: PublicClient, deployment: VerifiedDeployment, input: unknown) {
  const validated = validateIntentWire(input);
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  const typedData = flowIntentTypedData(validated.value, deployment.domain);
  const intent = typedData.message;
  const vault = deployment.vaults.find((v) => v.vault.toLowerCase() === intent.vault.toLowerCase());
  if (
    !vault || vault.policyHash.toLowerCase() !== intent.policyHash.toLowerCase() ||
    deployment.poolId.toLowerCase() !== intent.poolId.toLowerCase()
  ) throw new Error("Intent deployment mismatch");
  const digest = hashTypedData(typedData);
  const pin = { blockHash: deployment.verifiedBlockHash, requireCanonical: true } as const;
  const clearinghouse = { address: deployment.clearinghouse, abi: pairClearinghouseAbi, ...pin } as const;
  const [chainId, onchain, nonceUsed, state] = await Promise.all([
    client.getChainId(),
    client.readContract({ ...clearinghouse, functionName: "hashFlowIntent", args: [intent] }),
    client.readContract({ ...clearinghouse, functionName: "nonceUsed", args: [intent.vault, intent.nonce] }),
    readFlowState(client, deployment, vault.vault, pin),
  ]);
  if (chainId !== deployment.chainId || onchain !== digest) {
    throw new Error("Signing domain or onchain flow digest mismatch");
  }
  const mine = state.flow.open && state.flow.id === digest;
  const status = mine ? "open" : nonceUsed ? "spent" : state.flow.open ? "foreign" : "unopened";
  const flow = status === "open"
    ? {
      sold: state.sold,
      bought: null,
      remaining: state.sold === null ? null : intent.sellAmount - state.sold,
    }
    : status === "spent"
    ? { sold: null, bought: null, remaining: null }
    : { sold: 0n, bought: 0n, remaining: intent.sellAmount };
  return {
    digest,
    typedData,
    curator: vault.curator,
    asOf: { number: deployment.blockNumber, hash: deployment.verifiedBlockHash },
    flow: { status, open: mine, id: state.flow.id, ...flow } as {
      status: "unopened" | "open" | "foreign" | "spent";
      open: boolean;
      id: typeof state.flow.id;
      sold: bigint | null;
      bought: bigint | null;
      remaining: bigint | null;
    },
    state,
  };
}
