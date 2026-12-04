import { afterEach, assert, clearStore, test } from "matchstick-as/assembly/index";
import { Settlement } from "../../generated/schema";
import { handleBatchSettled, handleSingleSettled, handleVaultSettled } from "../../src/clearinghouse";
import { settlementId } from "../../src/common";
import {
  batchId, clearinghouse, demoBatch, demoLeg, legAAmounts, legBAmounts,
  runner, singleSettlement, useDemoContext, vaultA, vaultB,
} from "./demo-events";

afterEach(() => clearStore());

test("batch header records paired values and resolves both derived legs", () => {
  useDemoContext(clearinghouse);
  handleVaultSettled(demoLeg(vaultA, 23, legAAmounts));
  handleVaultSettled(demoLeg(vaultB, 25, legBAmounts));
  handleBatchSettled(demoBatch());
  const key = settlementId(clearinghouse, batchId);
  const id = key.toHexString();
  assert.fieldEquals("Settlement", id, "mode", "PAIRED");
  assert.fieldEquals("Settlement", id, "batchId", batchId.toHexString());
  assert.fieldEquals("Settlement", id, "pair", clearinghouse.toHexString());
  assert.fieldEquals("Settlement", id, "solver", runner.toHexString());
  assert.fieldEquals("Settlement", id, "priceWad", "1000000000000000000");
  assert.fieldEquals("Settlement", id, "matched0", "100000000000000000");
  assert.fieldEquals("Settlement", id, "matched1", "100000000000000000");
  assert.fieldEquals("Settlement", id, "crossingEnabled", "true");
  assert.fieldEquals("Settlement", id, "logIndex", "26");
  assert.i32Equals(Settlement.load(key)!.legs.load().length, 2);
});

test("single header retains null paired fields and nullable transaction recipient", () => {
  useDemoContext(clearinghouse);
  const event = singleSettlement();
  event.transaction.to = null;
  handleSingleSettled(event);
  const key = settlementId(clearinghouse, batchId);
  assert.fieldEquals("Settlement", key.toHexString(), "mode", "SINGLE");
  const settlement = Settlement.load(key)!;
  assert.assertNull(settlement.get("matched0"));
  assert.assertNull(settlement.get("matched1"));
  assert.assertNull(settlement.get("crossingEnabled"));
  assert.assertNull(settlement.get("transactionTo"));
});
