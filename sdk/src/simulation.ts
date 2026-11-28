import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  type Hash,
  type Hex,
  type PublicClient,
  zeroAddress,
} from "viem";
import { pairClearinghouseAbi, strategyVaultAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";
import { type Intent, toRuntimeIntent } from "./intent";
import { isAddress, isHash } from "./validation";

type SignedLeg = { intent: Intent; signature: Hex };
export type SettlementCall =
  | { mode: "single"; leg: SignedLeg; plan: { residualBuy: bigint; feeQuote: bigint } }
  | {
    mode: "paired";
    a: SignedLeg;
    b: SignedLeg;
    plan: {
      enableCross: boolean;
      residualBuyA: bigint;
      residualBuyB: bigint;
      feeAQuote: bigint;
      feeBQuote: bigint;
    };
  };

export type SettlementSimulation =
  | {
    ok: true;
    value: { blockNumber: bigint; blockHash: Hash; batchId: Hash; to: Address; account: Address; data: Hex };
  }
  | { ok: false; errors: { code: string; path: string; detail?: string }[] };

const simulationAbi: Abi = [
  ...pairClearinghouseAbi,
  ...strategyVaultAbi.filter((item) => item.type === "error"),
];
const failed = (code: string, path: string, detail?: string): SettlementSimulation => ({
  ok: false,
  errors: [{ code, path, ...(detail ? { detail } : {}) }],
});

/** eth_call on the verified snapshot, from the actual solver. Returning calldata does not submit it. */
export async function simulateSettlement(
  client: PublicClient,
  deployment: VerifiedDeployment,
  call: SettlementCall,
  solver: Address,
): Promise<SettlementSimulation> {
  if (!isAddress(solver) || solver.toLowerCase() === zeroAddress) return failed("invalid-address", "solver");
  if (call.mode !== "single" && call.mode !== "paired") return failed("invalid-mode", "mode");
  try {
    const legs = call.mode === "single" ? [call.leg] : [call.a, call.b];
    for (const [index, { intent, signature }] of legs.entries()) {
      const identity = call.mode === "paired"
        ? deployment.vaults[index]
        : deployment.vaults.find((v) => v.vault.toLowerCase() === intent.vault.toLowerCase());
      if (
        !identity || identity.vault.toLowerCase() !== intent.vault.toLowerCase() ||
        identity.policyHash.toLowerCase() !== intent.policyHash.toLowerCase() ||
        deployment.poolId.toLowerCase() !== intent.poolId.toLowerCase()
      ) {
        return failed("wrong-deployment", "legs." + index);
      }
      if (!/^0x(?:[\da-fA-F]{2})*$/.test(signature)) {
        return failed("invalid-signature", "legs." + index + ".signature");
      }
    }
    if (await client.getChainId() !== deployment.chainId) return failed("wrong-chain", "chainId");
    const canonical = async () =>
      (await client.getBlock({ blockNumber: deployment.blockNumber })).hash === deployment.verifiedBlockHash;
    if (!await canonical()) return failed("snapshot-reorg", "blockHash");

    const request = {
      address: deployment.clearinghouse,
      account: solver,
      abi: simulationAbi,
      blockNumber: deployment.blockNumber,
    } as const;
    const action = call.mode === "single"
      ? {
        functionName: "executeSingle",
        args: [toRuntimeIntent(call.leg.intent), call.leg.signature, call.plan],
      } as const
      : {
        functionName: "execute",
        args: [
          toRuntimeIntent(call.a.intent),
          toRuntimeIntent(call.b.intent),
          call.a.signature,
          call.b.signature,
          call.plan,
        ],
      } as const;
    const data = encodeFunctionData({ abi: pairClearinghouseAbi, ...action });
    const { result: batchId } = await client.simulateContract({ ...request, ...action });
    if (!isHash(batchId)) return failed("invalid-simulation-result", "batchId");
    if (!await canonical()) return failed("snapshot-reorg", "blockHash");
    return {
      ok: true,
      value: {
        blockNumber: deployment.blockNumber,
        blockHash: deployment.verifiedBlockHash,
        batchId,
        account: solver,
        to: deployment.clearinghouse,
        data,
      },
    };
  } catch (error) {
    if (error instanceof BaseError) {
      const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
      if (reverted instanceof ContractFunctionRevertedError) {
        return failed("simulation-reverted", "call", reverted.data?.errorName ?? reverted.shortMessage);
      }
      return failed("simulation-failed", "call", error.shortMessage);
    }
    return failed("simulation-failed", "call", error instanceof Error ? error.message : undefined);
  }
}
