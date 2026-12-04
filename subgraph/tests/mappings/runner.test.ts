import { BigInt } from "@graphprotocol/graph-ts";
import { afterEach, assert, clearStore, test } from "matchstick-as/assembly/index";
import { eventId, settlementId } from "../../src/common";
import { handleRebalanced } from "../../src/runner";
import { batchId, caller, clearinghouse, demoRebalanced, runner, transactionHash, useDemoContext, vaultA } from "./demo-events";

afterEach(() => clearStore());

test("two runner events preserve caller, sender, direction and direct batchId", () => {
  useDemoContext(runner);
  handleRebalanced(demoRebalanced(caller, true, 27));
  handleRebalanced(demoRebalanced(vaultA, false, 28));
  const first = eventId(transactionHash, BigInt.fromI32(27)).toHexString();
  const second = eventId(transactionHash, BigInt.fromI32(28)).toHexString();
  assert.entityCount("WorkspaceRebalance", 2);
  assert.entityCount("Settlement", 0);
  assert.fieldEquals("WorkspaceRebalance", first, "caller", caller.toHexString());
  assert.fieldEquals("WorkspaceRebalance", first, "runner", runner.toHexString());
  assert.fieldEquals("WorkspaceRebalance", first, "position", "298388523562565659");
  assert.fieldEquals("WorkspaceRebalance", first, "vaultASoldToken0", "true");
  assert.fieldEquals("WorkspaceRebalance", second, "caller", vaultA.toHexString());
  assert.fieldEquals("WorkspaceRebalance", second, "transactionFrom", caller.toHexString());
  assert.fieldEquals("WorkspaceRebalance", second, "vaultASoldToken0", "false");
  assert.fieldEquals("WorkspaceRebalance", second, "batchId", batchId.toHexString());
  assert.fieldEquals("WorkspaceRebalance", second, "settlement", settlementId(clearinghouse, batchId).toHexString());
});
