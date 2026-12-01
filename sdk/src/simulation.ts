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
import { pairClearinghouseAbi, strategyVaultAbi, vennorHookAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";
import { hashFlowIntent, type Intent, toRuntimeIntent } from "./intent";
import { isAddress, isHash } from "./validation";

type SignedLeg = { intent: Intent; signature: Hex };
/**
 * `flow-open` rests the leg with the curator's `FlowIntent` signature and spends the nonce. A resume is
 * an ordinary `single` or `paired` call for the same struct, signed by the curator over its `Intent`
 * digest; its plan quotes the whole unmatched part of the leg.
 */
export type SettlementCall =
  | { mode: "flow-open"; leg: SignedLeg }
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
    /** For `flow-open`, `batchId` and `flowId` are both the flow id the call returns. */
    value: {
      blockNumber: bigint;
      blockHash: Hash;
      batchId: Hash;
      flowId?: Hash;
      to: Address;
      account: Address;
      data: Hex;
    };
  }
  | { ok: false; errors: { code: string; path: string; detail?: string; reason?: string }[] };

const simulationAbi: Abi = [
  ...pairClearinghouseAbi,
  ...strategyVaultAbi.filter((item) => item.type === "error"),
  ...vennorHookAbi.filter((item) => item.type === "error"),
];
const failed = (code: string, path: string, detail?: string, reason?: string): SettlementSimulation => ({
  ok: false,
  errors: [{ code, path, ...(detail ? { detail } : {}), ...(reason ? { reason } : {}) }],
});
/** Stable reasons for reverts a flow path adds; the error name stays in `detail`. */
const reasons: Record<string, string> = {
  FlowActive: "flow-active",
  PoolNotOpen: "pool-not-open",
  LiquidityExhausted: "liquidity-exhausted",
  InvalidOrder: "invalid-order",
  OpenNotApproved: "open-not-approved",
  InvalidFill: "invalid-fill",
};

/** eth_call on the verified snapshot, from the actual solver. Returning calldata does not submit it. */
export async function simulateSettlement(
  client: PublicClient,
  deployment: VerifiedDeployment,
  call: SettlementCall,
  solver: Address,
): Promise<SettlementSimulation> {
  if (!isAddress(solver) || solver.toLowerCase() === zeroAddress) return failed("invalid-address", "solver");
  if (call.mode !== "single" && call.mode !== "paired" && call.mode !== "flow-open") {
    return failed("invalid-mode", "mode");
  }
  const legs = call.mode === "paired" ? [call.a, call.b] : [call.leg];
  try {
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
    if (call.mode === "flow-open") {
      const action = {
        functionName: "openFlow",
        args: [toRuntimeIntent(call.leg.intent), call.leg.signature],
      } as const;
      const data = encodeFunctionData({ abi: pairClearinghouseAbi, ...action });
      const { result: flowId } = await client.simulateContract({ ...request, ...action });
      if (flowId !== hashFlowIntent(call.leg.intent, deployment.domain)) {
        return failed("invalid-simulation-result", "flowId");
      }
      if (!await canonical()) return failed("snapshot-reorg", "blockHash");
      return {
        ok: true,
        value: {
          blockNumber: deployment.blockNumber,
          blockHash: deployment.verifiedBlockHash,
          batchId: flowId,
          flowId,
          account: solver,
          to: deployment.clearinghouse,
          data,
        },
      };
    }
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
        const name = reverted.data?.errorName;
        let reason = name ? reasons[name] : undefined;
        if (name === "InvalidSignature" && call.mode !== "flow-open" && await resuming(client, deployment, legs)) {
          reason = "resume-needs-intent-signature";
        }
        return failed("simulation-reverted", "call", name ?? reverted.shortMessage, reason);
      }
      return failed("simulation-failed", "call", error.shortMessage);
    }
    return failed("simulation-failed", "call", error instanceof Error ? error.message : undefined);
  }
}

/** True when a leg's vault had this intent's flow open at the snapshot: the call was a resume. */
async function resuming(client: PublicClient, deployment: VerifiedDeployment, legs: SignedLeg[]) {
  for (const { intent } of legs) {
    try {
      const [open, , , , , id] = await client.readContract({
        address: intent.vault,
        abi: strategyVaultAbi,
        functionName: "flow",
        blockNumber: deployment.blockNumber,
      });
      if (open && id === hashFlowIntent(intent, deployment.domain)) return true;
    } catch { /* Without the flow read the revert keeps its error name only. */ }
  }
  return false;
}
