import { afterEach, assert, clearStore, test } from "matchstick-as/assembly/index";
import { handleBatchSettled } from "../../src/clearinghouse";
import { handleRebalanced } from "../../src/runner";
import {
  caller, clearinghouse, demoBatch, demoRebalanced, manifestHash, runner, sourceRevision, useDemoContext, vaultA, vaultB,
} from "./demo-events";

afterEach(() => clearStore());

function assertPair(): void {
  const id = clearinghouse.toHexString();
  assert.entityCount("Pair", 1);
  assert.fieldEquals("Pair", id, "chainId", "1301");
  assert.fieldEquals("Pair", id, "kind", "WORKSPACE_DEMO");
  assert.fieldEquals("Pair", id, "manifestHash", manifestHash.toHexString());
  assert.fieldEquals("Pair", id, "sourceRevision", sourceRevision);
  assert.fieldEquals("Pair", id, "clearinghouse", id);
  assert.fieldEquals("Pair", id, "runner", runner.toHexString());
  assert.fieldEquals("Pair", id, "vaultA", vaultA.toHexString());
  assert.fieldEquals("Pair", id, "vaultB", vaultB.toHexString());
  assert.fieldEquals("Pair", id, "startBlock", "69472428");
}

test("either datasource can initialize the same immutable pair", () => {
  useDemoContext(clearinghouse);
  handleBatchSettled(demoBatch());
  assertPair();
  clearStore();

  useDemoContext(runner);
  handleRebalanced(demoRebalanced(caller, true, 27));
  assertPair();
  useDemoContext(clearinghouse);
  handleBatchSettled(demoBatch());
  assertPair();
});

test("runner handler rejects the clearinghouse as the event source", () => {
  useDemoContext(runner);
  const event = demoRebalanced(caller, true, 27);
  event.address = clearinghouse;
  handleRebalanced(event);
}, true);

test("an existing pair rejects a conflicting datasource context", () => {
  useDemoContext(clearinghouse);
  handleBatchSettled(demoBatch());
  useDemoContext(runner, caller);
  handleRebalanced(demoRebalanced(caller, true, 27));
}, true);
