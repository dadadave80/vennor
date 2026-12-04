import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import { afterEach, assert, clearStore, newMockEvent, test } from "matchstick-as/assembly/index";
import { VaultSettled } from "../generated/PairClearinghouse/PairClearinghouse";
import { Rebalanced } from "../generated/WorkspaceRebalancer/WorkspaceRebalancer";
import { ProbeTrace } from "../generated/schema";
import { handleVaultSettled } from "../clearinghouse";
import { handleRebalanced } from "../runner";

afterEach(() => clearStore());

test("shared trace retains handler order and the runner event fields", () => {
  const caller = Address.fromString("0xdadada4e8038641212262fd94e816d4a57cdc751");
  const batchId = Bytes.fromHexString("0x415b5241a0ac42ecf49a6e80a220445ac4024981b22d248a14f742e3966f266b");
  const runner = changetype<Rebalanced>(newMockEvent());
  runner.logIndex = BigInt.fromI32(27);
  runner.parameters = [
    new ethereum.EventParam("caller", ethereum.Value.fromAddress(caller)),
    new ethereum.EventParam("batchId", ethereum.Value.fromFixedBytes(batchId)),
    new ethereum.EventParam("vaultASoldToken0", ethereum.Value.fromBoolean(false)),
  ];
  const settlement = changetype<VaultSettled>(newMockEvent());
  settlement.transaction = runner.transaction;
  settlement.logIndex = BigInt.fromI32(23);

  handleRebalanced(runner);
  handleVaultSettled(settlement);

  const trace = ProbeTrace.load(runner.transaction.hash)!;
  assert.i32Equals(trace.logIndexes.length, 2);
  assert.bigIntEquals(trace.logIndexes[0], runner.logIndex);
  assert.bigIntEquals(trace.logIndexes[1], settlement.logIndex);
  assert.bytesEquals(trace.caller!, caller);
  assert.bytesEquals(trace.batchId!, batchId);
});
