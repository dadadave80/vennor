import { BigInt } from "@graphprotocol/graph-ts";
import { assert, test } from "matchstick-as/assembly/index";
import { eventId, position, settlementId } from "../../src/common";
import { batchId, blockNumber, clearinghouse, runner, transactionHash } from "./demo-events";

test("event ids distinguish same-transaction logs and append little-endian indexes", () => {
  const a = eventId(transactionHash, BigInt.fromI32(23));
  const b = eventId(transactionHash, BigInt.fromI32(25));
  assert.assertTrue(!a.equals(b));
  assert.stringEquals(a.toHexString(), transactionHash.toHexString() + "17000000");
});

test("settlement ids are scoped to the clearinghouse", () => {
  assert.assertTrue(!settlementId(clearinghouse, batchId).equals(settlementId(runner, batchId)));
});

test("position preserves order across block boundaries", () => {
  const finalPosition = position(blockNumber, BigInt.fromString("4294967295"));
  assert.bigIntEquals(finalPosition.plus(BigInt.fromI32(1)), position(blockNumber.plus(BigInt.fromI32(1)), BigInt.zero()));
});

test("event id rejects an index outside the signed 32-bit range", () => {
  eventId(transactionHash, BigInt.fromString("2147483648"));
}, true);

test("position rejects an index that overlaps the next block", () => {
  position(blockNumber, BigInt.fromString("4294967296"));
}, true);
