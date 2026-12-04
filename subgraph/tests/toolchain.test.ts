import { expect, test } from "bun:test";
import { checkResponse, expectedTrace } from "../probe/check";
import runnerAbi from "../probe/abis/WorkspaceRebalancer.json";
import clearinghouseAbi from "../probe/abis/PairClearinghouse.json";

test("probe ABIs contain the complete event flags required by the hosted indexer", () => {
  for (const event of [...runnerAbi, ...clearinghouseAbi]) {
    expect(event.anonymous).toBe(false);
    for (const input of event.inputs) expect(typeof input.indexed).toBe("boolean");
  }
});

test("runner and cross-source acceptance indexes come from the real receipt", () => {
  expect(expectedTrace("runner").logIndexes).toEqual(["27"]);
  expect(expectedTrace("ordering").logIndexes).toEqual(["23", "25", "26", "27"]);
  expect(expectedTrace("ordering").blockNumber).toBe("69473992");
});

test("probe acceptance requires healthy indexing through the target block and exact order", () => {
  const probeTrace = expectedTrace("ordering");
  const _meta = { deployment: "fixture-cid", hasIndexingErrors: false, block: { number: 69473992 } };
  expect(checkResponse("ordering", { data: { _meta, probeTrace } }).logIndexes).toEqual(probeTrace.logIndexes);
  expect(() => checkResponse("ordering", { data: { _meta, probeTrace: {
    ...probeTrace, logIndexes: ["27", "23", "25", "26"],
  } } })).toThrow("invocation trace differs");
  expect(() => checkResponse("ordering", { data: { _meta: {
    ..._meta, block: { number: 69473991 },
  }, probeTrace } })).toThrow("has not indexed");
  expect(() => checkResponse("ordering", { data: { _meta: {
    ..._meta, hasIndexingErrors: true,
  }, probeTrace } })).toThrow("unhealthy");
});
