import { expect, test } from "bun:test";
import type { ActivityRow } from "../lib/pair-activity";
import { rebalanceReceipt } from "../lib/rebalance-receipt";

const vault = "0x25823B18694194dBf99a8de3783224d5471Fc844";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
function row(block: number, logIndex: number, event: ActivityRow["event"], args: ActivityRow["args"]): ActivityRow {
  return { txHash: hash(block), blockNumber: block, logIndex, vault, event, args };
}
const opened = row(10, 1, "FlowOpened", { flowId: hash(99), sellToken0: false, amount: "100" });
const fill = row(11, 1, "OrderFilled", { sold: "40", bought: "42" });
const closed = row(12, 1, "FlowClosed", { flowId: hash(99), sold: "40", bought: "42" });
const credited = row(12, 2, "FlowSettled", { batchId: hash(20), flowSell: "40", flowBuy: "42" });
const settled = row(12, 3, "VaultSettled", { batchId: hash(20), residualSell: "60", residualBuy: "61" });
const single = row(12, 4, "SingleSettled", { batchId: hash(20), solver: vault });

test("reconciles a vault's public fill and positive solver remainder in log order", () => {
  const receipt = rebalanceReceipt([single, closed, settled, credited, fill, opened]);
  expect(receipt?.settlement).toEqual(settled);
  expect(receipt?.fills).toEqual([fill]);
  expect(receipt?.publicSold).toBe(40n);
});

test("an open order can be followed while waiting for the next mined stage", () => {
  expect(rebalanceReceipt([opened, fill])?.settlement).toBeUndefined();
  expect(rebalanceReceipt([opened, fill])?.publicSold).toBe(40n);
  expect(rebalanceReceipt([fill])).toBeNull();
});

test("a cancellation, unrelated fill or unreconciled settlement never becomes a receipt", () => {
  const rest = [opened, closed, single, settled];
  expect(rebalanceReceipt([...rest, fill])).toBeNull();
  expect(rebalanceReceipt([...rest, credited, { ...fill, vault: `0x${'a'.repeat(40)}` }])).toBeNull();
  expect(rebalanceReceipt([...rest, credited, { ...fill, args: { sold: "39", bought: "42" } }])).toBeNull();
  expect(rebalanceReceipt([opened, fill, closed, credited, single, { ...settled, args: { ...settled.args, residualSell: "61" } }])).toBeNull();
});
