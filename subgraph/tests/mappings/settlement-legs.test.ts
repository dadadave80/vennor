import { BigInt } from "@graphprotocol/graph-ts";
import { afterEach, assert, clearStore, test } from "matchstick-as/assembly/index";
import { handleVaultSettled } from "../../src/clearinghouse";
import { eventId, settlementId } from "../../src/common";
import {
  batchId, blockHash, caller, clearinghouse, demoLeg, legAAmounts, legBAmounts,
  legFields, runner, transactionHash, useDemoContext, vaultA, vaultB,
} from "./demo-events";

afterEach(() => clearStore());

test("both real receipt legs preserve every event amount and provenance before their header arrives", () => {
  useDemoContext(clearinghouse);
  handleVaultSettled(demoLeg(vaultA, 23, legAAmounts));
  handleVaultSettled(demoLeg(vaultB, 25, legBAmounts));
  assert.entityCount("SettlementLeg", 2);
  assert.entityCount("Settlement", 0);

  const indexes = [23, 25];
  const vaults = [vaultA, vaultB];
  const amounts = [legAAmounts, legBAmounts];
  const positions = ["298388523562565655", "298388523562565657"];
  for (let i = 0; i < indexes.length; i++) {
    const index = BigInt.fromI32(indexes[i]);
    const id = eventId(transactionHash, index).toHexString();
    assert.fieldEquals("SettlementLeg", id, "settlement", settlementId(clearinghouse, batchId).toHexString());
    assert.fieldEquals("SettlementLeg", id, "vault", vaults[i].toHexString());
    for (let field = 0; field < legFields.length; field++) {
      assert.fieldEquals("SettlementLeg", id, legFields[field], amounts[i][field]);
    }
    assert.fieldEquals("SettlementLeg", id, "transactionHash", transactionHash.toHexString());
    assert.fieldEquals("SettlementLeg", id, "transactionFrom", caller.toHexString());
    assert.fieldEquals("SettlementLeg", id, "transactionTo", runner.toHexString());
    assert.fieldEquals("SettlementLeg", id, "blockNumber", "69473992");
    assert.fieldEquals("SettlementLeg", id, "blockHash", blockHash.toHexString());
    assert.fieldEquals("SettlementLeg", id, "timestamp", "1796326420");
    assert.fieldEquals("SettlementLeg", id, "logIndex", index.toString());
    assert.fieldEquals("SettlementLeg", id, "position", positions[i]);
  }
});
