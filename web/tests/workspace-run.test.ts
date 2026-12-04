import { expect, test } from "bun:test";
import {
  encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbiParameters,
  type Address, type Hash, type PublicClient, type TransactionReceipt,
} from "viem";
import { pairClearinghouseAbi } from "@vennor/sdk";
import type { WorkspaceSession } from "../lib/client";
import { readConfirmedRun, readRunPreview, runAbi, StaleRunPreviewError, submitRebalance } from "../lib/workspace-run";

const address = (digit: string) => ("0x" + digit.repeat(40)) as Address;
const hash = (digit: string) => ("0x" + digit.repeat(64)) as Hash;
const account = address("1"), batchId = hash("b"), blockHash = hash("8"), code = "0x60006000";
const deployment = { runner: address("2"), clearinghouse: address("3"), runtimeHash: keccak256(code) };
const vaultA = address("4"), vaultB = address("5"), token0 = address("6"), token1 = address("7");
const lot = 10n ** 17n;
type Pin = { blockHash?: Hash; requireCanonical?: boolean };
function fixture(epoch = 1n) {
  const pins: Pin[] = [];
  const writes: unknown[] = [];
  let moveDuringEstimate = false;
  const client = {
    getBlock: async () => ({ number: 8n, hash: blockHash }),
    getChainId: async () => 1301,
    getCode: async (pin: Pin) => { pins.push(pin); return code; },
    readContract: async (args: Pin & { functionName: string; address: Address }) => {
      pins.push(args);
      switch (args.functionName) {
        case "clearinghouse": expect(args.address).toBe(deployment.runner); return deployment.clearinghouse;
        case "LOT": expect(args.address).toBe(deployment.runner); return lot;
        case "vaultA": case "vaultB":
          expect(args.address).toBe(deployment.clearinghouse);
          return args.functionName === "vaultA" ? vaultA : vaultB;
        case "positionEpoch": expect(args.address).toBe(vaultA); return epoch;
        case "token0": case "token1":
          expect(args.address).toBe(vaultA); return args.functionName === "token0" ? token0 : token1;
        case "symbol": if (args.address === token0) return "ZERO"; expect(args.address).toBe(token1); return "ONE";
        default: throw Error(args.functionName);
      }
    },
    simulateContract: async () => ({}),
    estimateGas: async () => { if (moveDuringEstimate) epoch++; return 200_000n; },
  };
  const wallet = { getChainId: async () => 1301, getAddresses: async () => [account],
    sendTransaction: async (tx: unknown) => { writes.push(tx); return hash("9"); } };
  return { pins, writes, client: client as unknown as PublicClient,
    session: { client, wallet, account, deployment: { chainId: 1301, verifiedBlockHash: blockHash, blockNumber: 8n } } as unknown as WorkspaceSession,
    advanceAtEstimate() { moveDuringEstimate = true; } };
}

const runEvent = (sells0: boolean) => ({
  logIndex: 3,
  address: deployment.runner, topics: encodeEventTopics({ abi: runAbi, eventName: "Rebalanced", args: { caller: account, batchId } }),
  data: encodeAbiParameters(parseAbiParameters("bool"), [sells0]),
});
const batch = {
  address: deployment.clearinghouse, topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "BatchSettled", args: { solver: deployment.runner, batchId } }),
  data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"), [10n ** 18n, lot, lot, true]),
};
function fill(vault: Address, nonce: bigint, patch: { id?: Hash; sold?: bigint; buy?: bigint; residual?: bigint; fee?: bigint } = {}) {
  return { address: deployment.clearinghouse,
    topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "VaultSettled", args: { batchId: patch.id ?? batchId, vault } }),
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint128"),
      [nonce, patch.sold ?? lot, lot, patch.buy ?? lot, 0n, patch.residual ?? 0n, patch.fee ?? 0n, 0n, 0n, 0n, 0n, 0n, 42n]),
  };
}
function receipt(logs: unknown[]): TransactionReceipt {
  return { from: account, to: deployment.runner, status: "success", blockNumber: 8n, blockHash, transactionHash: hash("9"),
    gasUsed: 2n, effectiveGasPrice: 3n, logs } as TransactionReceipt;
}
function expectFlow(zeroFirst: boolean) {
  const zero = { symbol: "ZERO", amount: lot }, one = { symbol: "ONE", amount: lot };
  return { vaultA: { sends: zeroFirst ? zero : one, receives: zeroFirst ? one : zero },
    vaultB: { sends: zeroFirst ? one : zero, receives: zeroFirst ? zero : one } };
}

test("each direction uses the runner's registered vaults, lot and token order at one canonical block", async () => {
  for (const epoch of [1n, 2n]) {
    const { client, pins } = fixture(epoch);
    expect(await readRunPreview(client, deployment)).toEqual({ block: 8n, epoch, flow: expectFlow(epoch === 1n) });
    expect(pins.length).toBeGreaterThan(0);
    expect(pins.every(p => p.blockHash === blockHash && p.requireCanonical)).toBe(true);
  }
});
test("confirmed legs come from both matched vault events, independent of the latest epoch or log order", async () => {
  for (const nonce of [1n, 2n]) {
    const { client, pins } = fixture(7n);
    const tx = receipt([fill(vaultB, nonce), fill(vaultA, nonce), batch, runEvent(nonce === 1n)]);
    expect(await readConfirmedRun(client, tx, account, deployment)).toEqual({ block: 8n, hash: hash("9"),
      batchId, logIndex: 3, fee: 6n, flow: expectFlow(nonce === 1n) });
    expect(pins.every(p => p.blockHash === blockHash && p.requireCanonical)).toBe(true);
  }
});
test("wrong emitters, missing, duplicate and inconsistent vault/batch/caller events cannot confirm", async () => {
  const { client } = fixture();
  const a = fill(vaultA, 1n), b = fill(vaultB, 1n), r = runEvent(true);
  for (const logs of [
    [], [a, b, batch], [a, b, r], [a, batch, r], [a, a, batch, r], [a, b, b, batch, r],
    [a, b, batch, batch, r], [a, b, batch, r, r], [a, b, batch, { ...r, address: account }],
    [a, b, { ...batch, address: account }, r], [a, { ...b, address: vaultB }, batch, r],
    [a, fill(account, 1n), batch, r], [a, fill(vaultB, 1n, { id: hash("a") }), batch, r],
    [fill(vaultA, 1n, { sold: lot - 1n }), b, batch, r], [a, fill(vaultB, 1n, { buy: lot + 1n }), batch, r],
    [a, fill(vaultB, 1n, { residual: 1n }), batch, r], [a, fill(vaultB, 1n, { fee: 1n }), batch, r],
    [a, b, batch, runEvent(false)],
    [a, b, batch, { ...r, topics: encodeEventTopics({ abi: runAbi, eventName: "Rebalanced",
      args: { caller: vaultA, batchId } }) }],
    [a, b, { ...batch, topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "BatchSettled",
      args: { solver: vaultA, batchId } }) }, r],
    [a, b, { ...batch, topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "BatchSettled",
      args: { solver: deployment.runner, batchId: hash("a") } }) }, r],
    [a, b, { ...batch, data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"),
      [10n ** 18n, lot, lot, false]) }, r],
    [a, b, { ...batch, data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"),
      [10n ** 18n, lot - 1n, lot, true]) }, r],
  ]) expect(await readConfirmedRun(client, receipt(logs), account, deployment)).toBeNull();
  const tx = receipt([a, b, batch, r]);
  for (const patch of [{ status: "reverted" as const }, { from: vaultB }, { to: vaultB }]) {
    expect(await readConfirmedRun(client, { ...tx, ...patch }, account, deployment)).toBeNull();
  }
  await expect(readRunPreview(client, { ...deployment, runtimeHash: hash("0") })).rejects.toThrow(/verified/);
  await expect(readConfirmedRun(client, tx, account, { ...deployment, runtimeHash: hash("0") })).rejects.toThrow(/verified/);
  await expect(readConfirmedRun(client, { ...tx, blockHash: hash("0") }, account, deployment)).rejects.toThrow(/chain changed/);
});
test("stale epochs stop before the wallet prompt, including a change during estimation", async () => {
  const state = fixture(3n);
  await expect(submitRebalance(state.session, deployment, 1n)).rejects.toBeInstanceOf(StaleRunPreviewError);
  state.advanceAtEstimate();
  await expect(submitRebalance(state.session, deployment, 3n)).rejects.toBeInstanceOf(StaleRunPreviewError);
  expect(state.writes).toHaveLength(0);
});
test("a current epoch sends the original zero-value rebalance call", async () => {
  const state = fixture(3n);
  expect(await submitRebalance(state.session, deployment, 3n)).toBe(hash("9"));
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]).toMatchObject({ account, to: deployment.runner,
    data: encodeFunctionData({ abi: runAbi, functionName: "rebalance" }) });
});

test("historical receipt must identify the selected runner event, block, transaction and wallet", async () => {
  const { readHistoricalRun } = await import("../lib/workspace-history-receipt");
  const logs = [fill(vaultA, 1n), fill(vaultB, 1n), batch, runEvent(true)]
    .map((log, logIndex) => ({ ...log, logIndex }));
  const tx = receipt(logs);
  const { client } = fixture();
  const reader = Object.assign(client, { getTransactionReceipt: async () => tx });
  const row = { transactionHash: tx.transactionHash, blockNumber: "8", blockHash,
    logIndex: "3", caller: account, batchId };
  expect((await readHistoricalRun(reader, row, account, deployment))?.flow).toEqual(expectFlow(true));
  for (const patch of [{ transactionHash: hash("e") }, { blockHash: hash("e") }, { blockNumber: "7" },
    { logIndex: "1" }, { batchId: hash("e") }, { caller: address("8") }]) {
    expect(await readHistoricalRun(reader, { ...row, ...patch }, account, deployment)).toBeNull();
  }
  tx.logs.push(tx.logs[3]!);
  expect(await readHistoricalRun(reader, row, account, deployment)).toBeNull();
});
