import { expect, test } from "bun:test";
import { decodeEventLog, type Hex } from "viem";
import { runAbi } from "../lib/workspace-run";
import fixture from "./fixtures/workspace-run.json";

test("the fixed caller filter returns the direct Rebalanced event mined at log 27", () => {
  const { positive, negative, receipt, block } = fixture;
  expect(fixture.chainId).toBe(1301);
  expect(positive.status).toBe("1");
  expect(positive.result).toHaveLength(1);
  expect(negative).toEqual({ status: "0", message: "No logs found", result: [] });
  const row = positive.result[0]!;
  expect(row.transactionHash).toBe("0xf9d315bcca73909c39f70fbd594f82af7f1df60b79d8084a9bc460d76600db88");
  expect(BigInt(row.logIndex)).toBe(27n);
  expect(BigInt(row.blockNumber)).toBe(69_473_992n);
  expect(receipt.transactionHash).toBe(row.transactionHash);
  expect(receipt.status).toBe("0x1");
  expect(receipt.to).toBe(row.address);
  expect(receipt.blockHash).toBe(block.hash);
  expect(receipt.blockNumber).toBe(block.number);
  expect(row.blockNumber).toBe(block.number);
  expect(row.timeStamp).toBe(block.timestamp);
  const mined = receipt.logs.find(log => log.logIndex === row.logIndex)!;
  expect(mined.blockHash).toBe(block.hash);
  expect(mined.address).toBe(row.address);
  expect(mined.removed).toBe(false);
  expect(row.topics).toEqual([...mined.topics, null]);
  expect(mined.data).toBe(row.data);
  const event = decodeEventLog({
    abi: runAbi, data: mined.data as Hex, topics: mined.topics as [Hex, ...Hex[]], strict: true,
  });
  expect(event.eventName).toBe("Rebalanced");
  expect(event.args.caller.toLowerCase()).toBe(receipt.from);
  expect(event.args.batchId).toBe("0x415b5241a0ac42ecf49a6e80a220445ac4024981b22d248a14f742e3966f266b");
  expect(event.args.vaultASoldToken0).toBe(true);
});
