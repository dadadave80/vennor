import { expect, test } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiParameters, type Address, type Hash, type TransactionReceipt } from "viem";
import { pairClearinghouseAbi } from "@vennor/sdk";
import { readRunReceipt, runAbi, workspaceLot } from "../lib/workspace-run";

const address = (digit: string) => ("0x" + digit.repeat(40)) as Address;
const hash = (digit: string) => ("0x" + digit.repeat(64)) as Hash;
const account = address("1"), batchId = hash("b");
const deployment = { runner: address("2"), clearinghouse: address("3"), runtimeHash: hash("4") };
const run = {
  address: deployment.runner, topics: encodeEventTopics({ abi: runAbi, eventName: "Rebalanced", args: { caller: account, batchId } }),
  data: encodeAbiParameters(parseAbiParameters("bool"), [true]),
};
const batch = {
  address: deployment.clearinghouse, topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "BatchSettled", args: { solver: deployment.runner, batchId } }),
  data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"), [10n ** 18n, workspaceLot, workspaceLot, true]),
};
const receipt = { from: account, to: deployment.runner, status: "success", blockNumber: 8n, transactionHash: hash("9"),
  gasUsed: 2n, effectiveGasPrice: 3n, logs: [run, batch] as TransactionReceipt["logs"] } as TransactionReceipt;

test("confirms the visitor's mined batch using both emitting contracts", () => {
  expect(readRunReceipt(receipt, account, deployment)).toEqual({ batchId, vaultASoldToken0: true, matched0: workspaceLot,
    matched1: workspaceLot, block: 8n, hash: receipt.transactionHash, fee: 6n });
});
test("refuses another wallet, failed transactions and missing or unrelated clearinghouse evidence", () => {
  for (const changed of [{ from: address("a") }, { to: address("a") }, { status: "reverted" as const }, { logs: [] },
    { logs: [run, { ...batch, address: address("a") }] as TransactionReceipt["logs"] }, { logs: [{ ...run, address: address("a") }, batch] as TransactionReceipt["logs"] },
    { logs: [run, { ...batch, topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "BatchSettled",
      args: { solver: deployment.runner, batchId: hash("a") } }) }] as TransactionReceipt["logs"] }]) {
    expect(readRunReceipt({ ...receipt, ...changed }, account, deployment)).toBeNull();
  }
});
