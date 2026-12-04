import { Rebalanced } from "../generated/WorkspaceRebalancer/WorkspaceRebalancer";
import { WorkspaceRebalance } from "../generated/schema";
import { ensurePair, eventId, setProvenance, settlementId } from "./common";

export function handleRebalanced(event: Rebalanced): void {
  const pair = ensurePair(event.address, "runner");
  const params = event.params;
  const row = new WorkspaceRebalance(eventId(event.transaction.hash, event.logIndex));
  row.pair = pair.id;
  row.settlement = settlementId(pair.id, params.batchId);
  row.batchId = params.batchId;
  row.runner = event.address;
  row.caller = params.caller;
  row.vaultASoldToken0 = params.vaultASoldToken0;
  setProvenance(row, event);
  row.save();
}
