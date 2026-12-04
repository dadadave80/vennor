import { expect, test } from "bun:test";
import { block, receipt } from "../fixtures/demo-run.json";
import { checkParity, expectedRows } from "../scripts/check-parity";

test("requires the exact four canonical runner and settlement rows", () => {
  const rows = expectedRows(receipt, block);
  expect(rows.workspaceRebalances[0].logIndex).toBe("27");
  expect(rows.settlements[0].logIndex).toBe("26");
  expect(rows.settlementLegs.map(leg => leg.logIndex)).toEqual(["23", "25"]);
  expect(rows.settlementLegs.map(leg => leg.matchedBuy)).toEqual(["100000000000000000", "100000000000000000"]);

  const deployment = "test-deployment";
  const _meta = { deployment, hasIndexingErrors: false, block: { number: 69473992 } };
  expect(checkParity(rows, { data: { ...rows, _meta } }, deployment).receipt).toBe(receipt.transactionHash);
  expect(() => checkParity(rows, { data: { ...rows, _meta, settlementLegs: [] } }, deployment)).toThrow();
  const altered = structuredClone(rows);
  altered.settlementLegs[0].chargedCostQuote = String(BigInt(altered.settlementLegs[0].chargedCostQuote) + 1n);
  expect(() => checkParity(rows, { data: { ...altered, _meta } }, deployment)).toThrow();
  expect(() => checkParity(rows, { data: { ...rows, _meta } }, "wrong-deployment")).toThrow();
  expect(() => expectedRows(receipt, { ...block, hash: "0x" + "00".repeat(32) })).toThrow();
});
