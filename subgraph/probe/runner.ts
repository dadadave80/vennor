import { Rebalanced } from "./generated/WorkspaceRebalancer/WorkspaceRebalancer";
import { appendLog } from "./trace";

export function handleRebalanced(event: Rebalanced): void {
  const trace = appendLog(event);
  trace.caller = event.params.caller;
  trace.batchId = event.params.batchId;
  trace.vaultASoldToken0 = event.params.vaultASoldToken0;
  trace.save();
}
