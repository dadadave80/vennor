import { isAddressEqual, type Address, type Hash, type PublicClient } from "viem";
import { readConfirmedRun, type RunDeployment } from "./workspace-run";

type SelectedEvent = {
  transactionHash: Hash; blockNumber: string; blockHash: Hash;
  logIndex: string; caller: Address; batchId: Hash;
};

export async function readHistoricalRun(client: PublicClient, row: SelectedEvent, account: Address, deployment: RunDeployment) {
  if (!isAddressEqual(row.caller, account)) return null;
  const receipt = await client.getTransactionReceipt({ hash: row.transactionHash });
  if (receipt.transactionHash !== row.transactionHash || receipt.blockHash !== row.blockHash ||
      receipt.blockNumber.toString() !== row.blockNumber) return null;
  const result = await readConfirmedRun(client, receipt, account, deployment);
  return result && result.batchId === row.batchId && String(result.logIndex) === row.logIndex ? result : null;
}
