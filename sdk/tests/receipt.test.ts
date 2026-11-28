import { expect, test } from "bun:test";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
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

import { normalizeReceipt } from "../src/receipt";

test("an unmatched leg remains visible as a partial transaction-local receipt", () => {
  const r = normalizeReceipt(m, manifest.sourceRevision, {
    ...receipt([leg(0, 5n, 0n, 0n)]),
    transactionIndex: 0,
  });
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(r.value.kind).toBe("fragment");
    expect(r.value.events[0]?.logIndex).toBe(0);
    expect(r.value.reconciliation.status).toBe("partial");
  }
});

import {
  decodeFunctionData,
  domainSeparator,
  encodeFunctionData,
  getAbiItem,
  type Hex,
  keccak256,
} from "viem";
import { strategyVaultAbi } from "../src/abi";

function transfer(token: Address, from: Address, to: Address, value: bigint, logIndex: number): Log {
  return {
    ...meta,
    address: token,
    logIndex,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from, to },
    }) as Log["topics"],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}

function directSingleFixture() {
  const i = {
    vault: m.vaults[0].vault,
    poolId: m.poolId,
    policyHash: m.vaults[0].policyHash,
    nonce: 8n,
    positionEpoch: 2n,
    validAfter: 0n,
    deadline: 9999999999n,
    lower: -240,
    upper: 240,
    sellToken0: true,
    sellAmount: 5n,
    minBuyAmount: 10n,
    minLiquidity: 100n,
    maxActionCostQuote: 50n,
    maxExplicitFeeQuote: 1n,
    minPriceWad: 2n * 10n ** 18n,
    maxPriceWad: 2n * 10n ** 18n,
  };
  const plan = { residualBuy: 10n, feeQuote: 1n }, price = 2n * 10n ** 18n;
  const abi = getAbiItem({ abi: pairClearinghouseAbi, name: "executeSingle" }).inputs;
  const separator = domainSeparator({
    domain: {
      chainId: m.chainId,
      verifyingContract: m.clearinghouse,
      name: "VennorClearinghouse",
      version: "1",
    },
  });
  const batchId = keccak256(
    encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, abi[0], abi[2], { type: "address" }], [
      1,
      separator,
      i,
      plan,
      solver,
    ]),
  );
  const session: Log = {
    ...meta,
    address: i.vault,
    logIndex: 0,
    topics: encodeEventTopics({
      abi: strategyVaultAbi,
      eventName: "SessionFinished",
      args: { batchId },
    }) as Log["topics"],
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256"), [1n, 999n, 3n]),
  };
  const l: Log = {
    ...leg(0, 5n, 0n, 0n),
    logIndex: 1,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "VaultSettled",
      args: { batchId, vault: i.vault },
    }) as Log["topics"],
    data: encodeAbiParameters(legFields, [8n, 5n, 0n, 0n, 5n, 10n, 1n, 1n, 20n, 40n, 15n, 49n, 123n]),
  };
  const complete: Log = {
    ...single(),
    logIndex: 2,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "SingleSettled",
      args: { batchId, vault: i.vault, solver },
    }) as Log["topics"],
    data: encodeAbiParameters([{ type: "uint256" }], [price]),
  };
  const input = encodeFunctionData({
    abi: pairClearinghouseAbi,
    functionName: "executeSingle",
    args: [i, "0xdeadbeef", plan],
  });
  return {
    r: {
      ...receipt([
        transfer(m.currencies[1], solver, i.vault, 10n, 0),
        transfer(m.currencies[0], i.vault, solver, 5n, 1),
        transfer(m.currencies[1], i.vault, solver, 1n, 2),
        { ...session, logIndex: 3 },
        { ...l, logIndex: 4 },
        { ...complete, logIndex: 5 },
      ]),
      transactionIndex: 0,
    },
    transaction: {
      to: m.clearinghouse,
      from: solver,
      input,
      hash: tx,
      blockHash: block,
      transactionIndex: 0,
    },
  };
}

test("joins actual session and settlement events to exact calldata, excludes signatures, and preserves same-block history", () => {
  const { r, transaction } = directSingleFixture();
  const first = normalizeReceipt(m, manifest.sourceRevision, r, transaction);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  expect(first.value.reconciliation).toEqual({ status: "reconciled", missing: [] });
  expect(first.value.legs[0]).toMatchObject({
    remainingBudgetQuote: "999",
    positionEpoch: "3",
    lower: -240,
    upper: 240,
    after0: "15",
    after1: "49",
  });
  expect(first.value.legs[0]!.intentDigest).toMatch(/^0x[0-9a-f]{64}$/);
  expect(JSON.stringify(first.value)).not.toContain("deadbeef");
  const vault = m.vaults[0].vault,
    exit: Log = {
      ...meta,
      transactionHash: id,
      transactionIndex: 1,
      logIndex: 3,
      address: vault,
      topics: encodeEventTopics({
        abi: strategyVaultAbi,
        eventName: "Redeemed",
        args: { account: solver, receiver: solver },
      }) as Log["topics"],
      data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256"), [1n, 15n, 49n]),
    };
  const later = normalizeReceipt(m, manifest.sourceRevision, {
    ...r,
    transactionHash: id,
    transactionIndex: 1,
    logs: [exit],
  });
  expect(later.ok).toBe(true);
  if (later.ok) {
    expect(later.value.reconciliation.status).toBe("partial");
    expect(later.value.events[0]!.args.amount1).toBe("49");
  }
  expect(first.value.legs[0]!.after1).toBe("49");
  const args = decodeFunctionData({ abi: pairClearinghouseAbi, data: transaction.input });
  if (args.functionName !== "executeSingle") throw Error("fixture");
  const changed = encodeFunctionData({
    abi: pairClearinghouseAbi,
    functionName: "executeSingle",
    args: [{ ...args.args[0], upper: 300 }, args.args[1], args.args[2]],
  });
  for (
    const omitted of [undefined, { ...transaction, input: changed }, { ...transaction, to: m.factory }]
  ) {
    const p = normalizeReceipt(m, manifest.sourceRevision, r, omitted);
    expect(p.ok && p.value.reconciliation.status).toBe("partial");
    expect(p.ok && p.value.legs[0]!.upper).toBeNull();
  }
});
test("normalization rejects removed, repeated, misbound logs and keeps reverted calls distinct", () => {
  const { r, transaction } = directSingleFixture();
  for (
    const logs of [[r.logs[0]!, r.logs[0]!], [{ ...r.logs[0]!, removed: true }], [{
      ...r.logs[0]!,
      transactionIndex: 8,
    }]]
  ) {
    expect(normalizeReceipt(m, manifest.sourceRevision, { ...r, logs }, transaction).ok).toBe(false);
  }
  const v = normalizeReceipt(
    m,
    manifest.sourceRevision,
    { ...r, status: "reverted", logs: [] },
    transaction,
  );
  expect(v.ok && v.value.kind).toBe("reverted");
  expect(normalizeReceipt(m, manifest.sourceRevision, r, { ...transaction, blockHash: tx }).ok).toBe(
    false,
  );
});

test("paired reconciliation checks both operator epochs, exact directional crossing, and token payments", () => {
  const base = directSingleFixture(),
    { transaction } = base,
    prev = decodeFunctionData({ abi: pairClearinghouseAbi, data: transaction.input });
  if (prev.functionName !== "executeSingle") throw Error("fixture");
  const [a] = prev.args,
    b = {
      ...a,
      vault: m.vaults[1].vault,
      policyHash: m.vaults[1].policyHash,
      sellToken0: false,
      sellAmount: 10n,
      minBuyAmount: 5n,
    };
  const p = 2n * 10n ** 18n,
    plan = { enableCross: true, residualBuyA: 0n, residualBuyB: 0n, feeAQuote: 0n, feeBQuote: 0n };
  const params = getAbiItem({ abi: pairClearinghouseAbi, name: "execute" }).inputs;
  const domain = domainSeparator({
    domain: {
      chainId: m.chainId,
      verifyingContract: m.clearinghouse,
      name: "VennorClearinghouse",
      version: "1",
    },
  });
  const batchId = keccak256(
    encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, params[0], params[1], params[4], {
      type: "address",
    }], [0, domain, a, b, plan, solver]),
  );
  const logs: Log[] = [
    transfer(m.currencies[0], a.vault, b.vault, 5n, 0),
    transfer(m.currencies[1], b.vault, a.vault, 10n, 1),
  ];
  for (const i of [a, b]) {
    const matchedBuy = i.sellToken0 ? 10n : 5n, vault = i.vault;
    logs.push({
      ...meta,
      address: vault,
      logIndex: logs.length,
      topics: encodeEventTopics({
        abi: strategyVaultAbi,
        eventName: "SessionFinished",
        args: { batchId },
      }) as Log["topics"],
      data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256"), [0n, 2000n, 3n]),
    });
    logs.push({
      ...meta,
      logIndex: logs.length,
      topics: encodeEventTopics({
        abi: pairClearinghouseAbi,
        eventName: "VaultSettled",
        args: { batchId, vault },
      }) as Log["topics"],
      data: encodeAbiParameters(legFields, [
        8n,
        i.sellAmount,
        i.sellAmount,
        matchedBuy,
        0n,
        0n,
        0n,
        0n,
        20n,
        40n,
        i.sellToken0 ? 15n : 25n,
        i.sellToken0 ? 50n : 30n,
        123n,
      ]),
    });
  }
  logs.push({
    ...meta,
    logIndex: logs.length,
    topics: encodeEventTopics({
      abi: pairClearinghouseAbi,
      eventName: "BatchSettled",
      args: { batchId, solver },
    }) as Log["topics"],
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,bool"), [p, 5n, 10n, true]),
  });
  const input = encodeFunctionData({
    abi: pairClearinghouseAbi,
    functionName: "execute",
    args: [a, b, "0xaa", "0xbb", plan],
  });
  const decode = (logs: Log[]) =>
    normalizeReceipt(m, manifest.sourceRevision, { ...base.r, logs }, { ...transaction, input });
  const result = decode(logs);
  expect(result.ok && result.value.kind).toBe("paired");
  expect(result.ok && result.value.reconciliation).toEqual({ status: "reconciled", missing: [] });
  expect(result.ok && result.value.legs.map((l) => l.positionEpoch)).toEqual(["3", "3"]);
  const missing = decode(logs.slice(1));
  expect(missing.ok && missing.value.reconciliation.missing).toContain("settlement-token-transfers");
});

test("truncated clearinghouse evidence stays partial even when currency movements survive", () => {
  const { r, transaction } = directSingleFixture();
  const transfers = r.logs.filter((l) =>
    m.currencies.some((c) => c.toLowerCase() === l.address.toLowerCase())
  );
  expect(transfers.length).toBeGreaterThan(0);
  for (
    const input of [
      transaction.input,
      encodeFunctionData({
        abi: pairClearinghouseAbi,
        functionName: "cancelNonce",
        args: [m.vaults[0].vault, 0n],
      }),
    ]
  ) {
    const result = normalizeReceipt(m, manifest.sourceRevision, { ...r, logs: transfers }, {
      ...transaction,
      input,
    });
    expect(result.ok && result.value.kind).toBe("fragment");
    expect(result.ok && result.value.reconciliation.status).toBe("partial");
  }
});
