import { BigInt, ethereum } from "@graphprotocol/graph-ts";
import { ProbeTrace } from "./generated/schema";

export function appendLog(event: ethereum.Event): ProbeTrace {
  let trace = ProbeTrace.load(event.transaction.hash);
  if (trace == null) {
    trace = new ProbeTrace(event.transaction.hash);
    trace.blockNumber = event.block.number;
    trace.blockHash = event.block.hash;
    trace.logIndexes = new Array<BigInt>();
  }
  // Preserve the sequence delivered by the hosted indexer.
  const indexes = trace.logIndexes;
  indexes.push(event.logIndex);
  trace.logIndexes = indexes;
  return trace;
}
