import {
  encodeFunctionData, isAddressEqual, keccak256, parseAbi, parseEventLogs,
  type Address, type Hash, type TransactionReceipt,
} from "viem";
import { pairClearinghouseAbi } from "@vennor/sdk";
import { currentDeployment, sendWithMargin, type WorkspaceSession } from "./client";
import { publicChain } from "./chain";

export type RunDeployment = { runner: Address; clearinghouse: Address; runtimeHash: Hash };
export const runAbi = parseAbi([
  "function rebalance() returns (bytes32 batchId)",
  "function clearinghouse() view returns (address)",
  "event Rebalanced(address indexed caller, bytes32 indexed batchId, bool vaultASoldToken0)",
]);
export const workspaceLot = 10n ** 17n;

export async function submitRebalance(session: WorkspaceSession, d: RunDeployment) {
  const { client, wallet, account } = session;
  const verified = await currentDeployment(client, session.deployment);
  if (verified.chainId !== publicChain.id) throw Error("Select Unichain Sepolia to run a rebalance.");
  const [code, clearinghouse] = await Promise.all([
    client.getCode({ address: d.runner, blockNumber: verified.blockNumber }),
    client.readContract({ address: d.runner, abi: runAbi, functionName: "clearinghouse", blockNumber: verified.blockNumber }),
  ]);
  if (!code || keccak256(code) !== d.runtimeHash || !isAddressEqual(clearinghouse, d.clearinghouse)) {
    throw Error("The workspace contracts could not be verified. Refresh before signing.");
  }
  await client.simulateContract({ address: d.runner, abi: runAbi, functionName: "rebalance", account });
  const [selected] = await wallet.getAddresses();
  if (!selected || !isAddressEqual(selected, account) || await wallet.getChainId() !== publicChain.id) {
    throw Error("Your wallet account or network changed. Reconnect before signing.");
  }
  return sendWithMargin(client, wallet, { account, chain: publicChain, to: d.runner,
    data: encodeFunctionData({ abi: runAbi, functionName: "rebalance" }) });
}

export function readRunReceipt(receipt: TransactionReceipt, account: Address, d: RunDeployment) {
  if (receipt.status !== "success" || !receipt.to || !isAddressEqual(receipt.to, d.runner) ||
    !isAddressEqual(receipt.from, account)) return null;
  const events = parseEventLogs({ abi: runAbi, eventName: "Rebalanced", logs: receipt.logs });
  const run = events.find(e => isAddressEqual(e.address, d.runner) && isAddressEqual(e.args.caller, account));
  if (!run) return null;
  const batches = parseEventLogs({ abi: pairClearinghouseAbi, eventName: "BatchSettled", logs: receipt.logs });
  const batch = batches.find(e => isAddressEqual(e.address, d.clearinghouse) && e.args.batchId === run.args.batchId &&
    isAddressEqual(e.args.solver, d.runner) && e.args.crossingEnabled && e.args.matched0 === workspaceLot && e.args.matched1 === workspaceLot);
  return batch ? { batchId: run.args.batchId, vaultASoldToken0: run.args.vaultASoldToken0,
    matched0: batch.args.matched0, matched1: batch.args.matched1, block: receipt.blockNumber,
    hash: receipt.transactionHash, fee: receipt.gasUsed * receipt.effectiveGasPrice } : null;
}
