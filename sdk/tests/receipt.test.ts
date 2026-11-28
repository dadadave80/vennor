import { expect, test } from "bun:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  type Hash,
  parseAbiParameters,
  type TransactionReceipt,
} from "viem";
import manifest from "../../deployments/31337/seeded-pair.json";
import { pairClearinghouseAbi } from "../src/abi";
import { validateDeploymentManifest } from "../src/deployment";
import { decodeSettlementReceipt } from "../src/receipt";

type Log = TransactionReceipt["logs"][number];

const parsed = validateDeploymentManifest(manifest);
if (!parsed.ok) throw Error("Invalid fixture manifest");
const m = parsed.value;
const id = ("0x" + "12".repeat(32)) as Hash;
const tx = ("0x" + "34".repeat(32)) as Hash;
const block = ("0x" + "56".repeat(32)) as Hash;
const solver = m.vaults[0].curator;
const meta = {
  address: m.clearinghouse,
  blockHash: block,
  blockNumber: 24n,
  transactionHash: tx,
  transactionIndex: 0,
  removed: false,
};
const legFields = parseAbiParameters(
  "uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint128",
);

function leg(index: number, sold: bigint, matchedSell: bigint, matchedBuy: bigint): Log {
  const vault = m.vaults[index]!.vault;
  return {
    ...meta,
    logIndex: index,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "VaultSettled",
      args: { batchId: id, vault },
    }) as Log["topics"],
    data: encodeAbiParameters(legFields, [
      8n,
      sold,
      matchedSell,
      matchedBuy,
      sold - matchedSell,
      (sold - matchedSell) * 2n,
      1n,
      3n,
      20n,
      40n,
      15n,
      50n,
      123n,
    ]),
  };
}
function single(): Log {
  return {
    ...meta,
    logIndex: 1,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "SingleSettled",
      args: { batchId: id, vault: m.vaults[0].vault, solver },
    }) as Log["topics"],
    data: encodeAbiParameters([{ type: "uint256" }], [2_000_000_000n]),
  };
}
function paired(): Log {
  return {
    ...meta,
    logIndex: 2,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "BatchSettled",
      args: { batchId: id, solver },
    }) as Log["topics"],
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"), [
      2_000_000_000n,
      5n,
      10n,
      true,
    ]),
  };
}
function receipt(logs: Log[]) {
  return {
    chainId: m.chainId,
    status: "success" as const,
    transactionHash: tx,
    blockHash: block,
    blockNumber: 24n,
    logs,
  };
}

test("single receipts preserve per-vault before/after assets, costs and network identity from the log", () => {
  const result = decodeSettlementReceipt(m, receipt([leg(0, 5n, 0n, 0n), single()]));
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.mode).toBe("single");
    expect(result.value.transactionHash).toBe(tx);
    expect(result.value.legs[0]).toMatchObject({
      sold: 5n,
      matchedSell: 0n,
      residualBuy: 10n,
      explicitFeeQuote: 1n,
      chargedCostQuote: 3n,
      before0: 20n,
      after0: 15n,
      after1: 50n,
    });
  }
});
test("paired receipts require both vaults, matching legs and a distinct terminal event", () => {
  const a = leg(0, 8n, 5n, 10n), b = leg(1, 10n, 10n, 5n);
  expect(decodeSettlementReceipt(m, receipt([a, b, paired()])).ok).toBe(true);
  expect(decodeSettlementReceipt(m, receipt([a, paired()])).ok).toBe(false);
  expect(decodeSettlementReceipt(m, receipt([a, leg(1, 12n, 11n, 5n), paired()])).ok).toBe(false);
  expect(decodeSettlementReceipt(m, receipt([a, single()])).ok).toBe(false);
});
test("reject reverted, removed, foreign, malformed, duplicated and mixed-transaction logs", () => {
  const a = leg(0, 5n, 0n, 0n), end = single();
  for (
    const candidate of [
      { ...receipt([a, end]), status: "reverted" as const },
      { ...receipt([a, end]), chainId: 1 },
      receipt([{ ...a, removed: true }, end]),
      receipt([{ ...a, address: m.manager }, end]),
      receipt([a, { ...end, data: "0x" }]),
      receipt([a, end, { ...end, logIndex: 2 }]),
      receipt([a, { ...end, transactionHash: id }]),
      receipt([a, { ...end, blockHash: id }]),
    ]
  ) expect(decodeSettlementReceipt(m, candidate).ok).toBe(false);
});
