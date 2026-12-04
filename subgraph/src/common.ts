import { Address, BigInt, Bytes, dataSource, Entity, ethereum } from "@graphprotocol/graph-ts";
import { Pair } from "../generated/schema";

const MAX_POSITION_INDEX = BigInt.fromString("4294967296");
const MAX_EVENT_INDEX = BigInt.fromString("2147483648");

export function eventId(hash: Bytes, index: BigInt): Bytes {
  assert(index.ge(BigInt.zero()) && index.lt(MAX_EVENT_INDEX), "Invalid event log index");
  return hash.concatI32(index.toI32());
}

export function position(block: BigInt, index: BigInt): BigInt {
  assert(block.ge(BigInt.zero()) && index.ge(BigInt.zero()) && index.lt(MAX_POSITION_INDEX), "Invalid event position");
  return block.times(MAX_POSITION_INDEX).plus(index);
}

export function settlementId(clearinghouse: Bytes, batchId: Bytes): Bytes {
  return clearinghouse.concat(batchId);
}

export function ensurePair(source: Address, sourceKey: string): Pair {
  const context = dataSource.context();
  const clearinghouse = context.getBytes("clearinghouse");
  const runner = context.getBytes("runner");
  const manifestHash = context.getBytes("manifestHash");
  assert(source.equals(context.getBytes(sourceKey)), "Unexpected demo event source");

  let pair = Pair.load(clearinghouse);
  if (pair !== null) {
    assert(pair.runner.equals(runner) && pair.manifestHash.equals(manifestHash), "Conflicting demo pair context");
    return pair;
  }

  pair = new Pair(clearinghouse);
  pair.chainId = context.getBigInt("chainId");
  pair.kind = "WORKSPACE_DEMO";
  pair.manifestHash = manifestHash;
  pair.sourceRevision = context.getString("sourceRevision");
  pair.clearinghouse = clearinghouse;
  pair.runner = runner;
  pair.vaultA = context.getBytes("vaultA");
  pair.vaultB = context.getBytes("vaultB");
  pair.startBlock = context.getBigInt("startBlock");
  pair.save();
  return pair;
}

export function setProvenance(entity: Entity, event: ethereum.Event): void {
  entity.setBytes("transactionHash", event.transaction.hash);
  entity.setBytes("transactionFrom", event.transaction.from);
  const recipient = event.transaction.to;
  if (recipient !== null) entity.setBytes("transactionTo", recipient);
  entity.setBigInt("blockNumber", event.block.number);
  entity.setBytes("blockHash", event.block.hash);
  entity.setBigInt("timestamp", event.block.timestamp);
  entity.setBigInt("logIndex", event.logIndex);
  entity.setBigInt("position", position(event.block.number, event.logIndex));
}
