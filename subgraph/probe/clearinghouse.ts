import { BatchSettled, VaultSettled } from "./generated/PairClearinghouse/PairClearinghouse";
import { appendLog } from "./trace";

export function handleVaultSettled(event: VaultSettled): void {
  appendLog(event).save();
}

export function handleBatchSettled(event: BatchSettled): void {
  appendLog(event).save();
}
