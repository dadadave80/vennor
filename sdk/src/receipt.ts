import {
  type Address,
  decodeEventLog,
  getAbiItem,
  type Hash,
  type PublicClient,
  toEventSelector,
  type TransactionReceipt,
} from "viem";
import { pairClearinghouseAbi } from "./abi";
import type { VerifiedDeployment } from "./deployment";
import type { ValidationResult } from "./validation";

const settlementEvents = ["VaultSettled", "SingleSettled", "BatchSettled"].map((name) =>
  getAbiItem({ abi: pairClearinghouseAbi, name: name as "VaultSettled" | "SingleSettled" | "BatchSettled" })
);
const topics = new Set(settlementEvents.map(toEventSelector));
type Context = Pick<VerifiedDeployment, "chainId" | "clearinghouse" | "vaults">;
export type SettlementLeg = {
  batchId: Hash;
  vault: Address;
  nonce: bigint;
  sold: bigint;
  matchedSell: bigint;
  matchedBuy: bigint;
  residualSell: bigint;
  residualBuy: bigint;
  explicitFeeQuote: bigint;
  chargedCostQuote: bigint;
  before0: bigint;
  before1: bigint;
  after0: bigint;
  after1: bigint;
  liquidity: bigint;
};
type Completion =
  | { mode: "single"; vault: Address; batchId: Hash; solver: Address; priceWad: bigint }
  | {
    mode: "paired";
    batchId: Hash;
    solver: Address;
    priceWad: bigint;
    matched0: bigint;
    matched1: bigint;
    crossingEnabled: boolean;
  };

export type SettlementReceipt = Completion & {
  chainId: number;
  clearinghouse: Address;
  transactionHash: Hash;
  blockHash: Hash;
  blockNumber: bigint;
  legs: SettlementLeg[];
};
const invalid = (code: string, path: string) => ({ ok: false as const, errors: [{ code, path }] });
type MinedReceipt = Pick<
  TransactionReceipt,
  "status" | "logs" | "transactionHash" | "blockHash" | "blockNumber"
>;

/** Decode only the selected clearinghouse's transaction logs. No end-of-block balance reads enter the receipt. */
export function decodeSettlementReceipt(
  deployment: Context,
  receipt: MinedReceipt & { chainId: number },
): ValidationResult<SettlementReceipt> {
  if (receipt.chainId !== deployment.chainId) return invalid("wrong-chain", "chainId");
  if (receipt.status !== "success") return invalid("transaction-reverted", "status");
  const legs: SettlementLeg[] = [];
  let completion: Completion | undefined;
  let previousIndex = -1;
  for (const [i, log] of receipt.logs.entries()) {
    if (
      log.address.toLowerCase() !== deployment.clearinghouse.toLowerCase() || !log.topics[0] ||
      !topics.has(log.topics[0])
    ) continue;
    const path = "logs." + i;
    if (
      log.removed || log.transactionHash !== receipt.transactionHash || log.blockHash !== receipt.blockHash ||
      log.blockNumber !== receipt.blockNumber || log.logIndex === null || log.logIndex <= previousIndex
    ) {
      return invalid("inconsistent-log", path);
    }
    previousIndex = log.logIndex;
    if (completion) return invalid("unexpected-settlement-event", path);
    try {
      const event = decodeEventLog({
        abi: pairClearinghouseAbi,
        data: log.data,
        topics: log.topics,
        strict: true,
      });
      if (event.eventName === "VaultSettled") {
        const leg = event.args;
        if (
          !deployment.vaults.some((v) => v.vault.toLowerCase() === leg.vault.toLowerCase()) ||
          legs.some((v) => v.vault === leg.vault) || leg.sold !== leg.matchedSell + leg.residualSell ||
          (leg.residualSell === 0n) !== (leg.residualBuy === 0n) ||
          leg.chargedCostQuote < leg.explicitFeeQuote || leg.liquidity === 0n
        ) {
          return invalid("invalid-settlement-leg", path);
        }
        legs.push(leg);
      } else if (event.eventName === "SingleSettled") {
        completion = { mode: "single", ...event.args };
      } else if (event.eventName === "BatchSettled") {
        completion = { mode: "paired", ...event.args };
      }
    } catch {
      return invalid("invalid-event-encoding", path);
    }
  }
  if (!completion || completion.priceWad === 0n || legs.some((l) => l.batchId !== completion?.batchId)) {
    return invalid("incomplete-settlement", "logs");
  }
  if (completion.mode === "single") {
    if (
      legs.length !== 1 || legs[0]!.vault !== completion.vault || legs[0]!.matchedSell !== 0n ||
      legs[0]!.matchedBuy !== 0n
    ) {
      return invalid("invalid-single-settlement", "logs");
    }
  } else {
    if (legs.length !== 2) return invalid("invalid-paired-settlement", "logs");
    const [a, b] = legs as [SettlementLeg, SettlementLeg];
    if (
      a.vault.toLowerCase() !== deployment.vaults[0].vault.toLowerCase() ||
      b.vault.toLowerCase() !== deployment.vaults[1].vault.toLowerCase() ||
      a.matchedSell !== b.matchedBuy || a.matchedBuy !== b.matchedSell ||
      !((a.matchedSell === completion.matched0 && a.matchedBuy === completion.matched1) ||
        (a.matchedSell === completion.matched1 && a.matchedBuy === completion.matched0)) ||
      (!completion.crossingEnabled && (completion.matched0 !== 0n || completion.matched1 !== 0n))
    ) {
      return invalid("invalid-paired-settlement", "logs");
    }
  }
  return {
    ok: true,
    value: {
      ...completion,
      chainId: deployment.chainId,
      clearinghouse: deployment.clearinghouse,
      transactionHash: receipt.transactionHash,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      legs,
    },
  };
}

export async function readSettlementReceipt(
  client: PublicClient,
  deployment: Context,
  transactionHash: Hash,
): Promise<ValidationResult<SettlementReceipt>> {
  try {
    const chainId = await client.getChainId();
    if (chainId !== deployment.chainId) return invalid("wrong-chain", "chainId");
    const receipt = await client.getTransactionReceipt({ hash: transactionHash });
    const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (canonical.hash !== receipt.blockHash || receipt.transactionHash !== transactionHash) {
      return invalid("receipt-reorg", "blockHash");
    }
    return decodeSettlementReceipt(deployment, { ...receipt, chainId });
  } catch {
    return invalid("receipt-unavailable", "transactionHash");
  }
}
