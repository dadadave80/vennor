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

import { describe } from "bun:test";
import { type Abi, encodeEventTopics as topicsOf, type AbiEvent } from "viem";
import { vennorHookAbi } from "../src/abi";
import { hashFlowIntent, type Intent } from "../src/intent";

/** One mined log with strict ABI encoding: indexed arguments in topics, the rest in data. */
function event(abi: Abi, address: Address, eventName: string, args: Record<string, unknown>, logIndex: number): Log {
  const item = abi.find((e) => e.type === "event" && e.name === eventName) as AbiEvent;
  const body = item.inputs.filter((p) => !p.indexed);
  return {
    ...meta,
    address,
    logIndex,
    topics: topicsOf({
      abi: [item],
      eventName,
      args: Object.fromEntries(item.inputs.filter((p) => p.indexed).map((p) => [p.name!, args[p.name!]])),
    } as Parameters<typeof topicsOf>[0]) as Log["topics"],
    data: encodeAbiParameters(body, body.map((p) => args[p.name!])),
  };
}

const flowDomain = {
  name: "VennorClearinghouse",
  version: "1",
  chainId: BigInt(m.chainId),
  verifyingContract: m.clearinghouse,
} as const;
const flowIntent = (minBuyAmount = 10n): Intent => ({
  vault: m.vaults[0].vault,
  poolId: m.poolId,
  policyHash: m.vaults[0].policyHash,
  positionEpoch: "2",
  nonce: "8",
  validAfter: "0",
  deadline: "9999999999",
  lower: -240,
  upper: 240,
  sellToken0: true,
  sellAmount: "5",
  minBuyAmount: String(minBuyAmount),
  minLiquidity: "100",
  maxActionCostQuote: "50",
  maxExplicitFeeQuote: "1",
  minPriceWad: "2000000000000000000",
  maxPriceWad: "2000000000000000000",
});
type Resumed = {
  minBuyAmount?: bigint;
  flowSettled?: { flowSell: bigint; flowBuy: bigint; batchId?: Hash } | null;
  flowClosed?: { flowId?: Hash; sold: bigint; bought: bigint; lossQuote: bigint } | null;
  settled?: { sold: bigint; residualSell: bigint; residualBuy: bigint };
  charged?: bigint;
};

/**
 * A resumed single settlement at price 2: the flow sold 2 token0 for 5 token1 before the resume
 * (flow loss 1), the solver quoted 10 token1 for the whole unmatched 5 and pays ceil(10 * 3 / 5) = 6
 * for the 3 left. Value before 20 * 2 + 40 = 80, after 17 * 2 + 45 = 79: loss 1, expense 0 + fee 1,
 * charged max(1, 1) + 1 = 2.
 */
function resumedSingle(o: Resumed = {}) {
  const wire = flowIntent(o.minBuyAmount), i = {
    ...wire,
    nonce: 8n,
    positionEpoch: 2n,
    validAfter: 0n,
    deadline: 9999999999n,
    sellAmount: 5n,
    minBuyAmount: BigInt(wire.minBuyAmount),
    minLiquidity: 100n,
    maxActionCostQuote: 50n,
    maxExplicitFeeQuote: 1n,
    minPriceWad: 2n * 10n ** 18n,
    maxPriceWad: 2n * 10n ** 18n,
  };
  const plan = { residualBuy: 10n, feeQuote: 1n }, price = 2n * 10n ** 18n, vault = i.vault;
  const inputs = getAbiItem({ abi: pairClearinghouseAbi, name: "executeSingle" }).inputs;
  const batchId = keccak256(encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes32" }, inputs[0], inputs[2], { type: "address" }],
    [1, domainSeparator({ domain: flowDomain }), i, plan, solver],
  ));
  const flowId = hashFlowIntent(wire, flowDomain);
  const closed = o.flowClosed === undefined ? { sold: 2n, bought: 5n, lossQuote: 1n } : o.flowClosed;
  const credited = o.flowSettled === undefined ? { flowSell: 2n, flowBuy: 5n } : o.flowSettled;
  const settled = o.settled ?? { sold: 3n, residualSell: 3n, residualBuy: 6n };
  const logs: Omit<Log, "logIndex">[] = [
    event(vennorHookAbi, m.hook, "OrderCleared", { vault }, 0),
    transfer(m.currencies[0], m.manager, vault, 3n, 0),
    transfer(m.currencies[1], m.manager, vault, 5n, 0),
    ...(closed ? [event(strategyVaultAbi, vault, "FlowClosed", { flowId, ...closed }, 0)] : []),
    ...(credited
      ? [event(pairClearinghouseAbi, m.clearinghouse, "FlowSettled", { batchId, vault, ...credited }, 0)]
      : []),
    transfer(m.currencies[1], solver, vault, settled.residualBuy, 0),
    transfer(m.currencies[0], vault, solver, settled.residualSell, 0),
    transfer(m.currencies[1], vault, solver, 1n, 0),
    event(strategyVaultAbi, vault, "SessionFinished", {
      batchId,
      chargedCostQuote: o.charged ?? 2n,
      remainingBudgetQuote: 998n,
      positionEpoch: 3n,
    }, 0),
    event(pairClearinghouseAbi, m.clearinghouse, "VaultSettled", {
      batchId,
      vault,
      nonce: 8n,
      sold: settled.sold,
      matchedSell: 0n,
      matchedBuy: 0n,
      residualSell: settled.residualSell,
      residualBuy: settled.residualBuy,
      explicitFeeQuote: 1n,
      chargedCostQuote: o.charged ?? 2n,
      before0: 20n,
      before1: 40n,
      after0: 17n,
      after1: 45n,
      liquidity: 123n,
    }, 0),
    event(pairClearinghouseAbi, m.clearinghouse, "SingleSettled", { batchId, vault, solver, priceWad: price }, 0),
  ];
  return {
    flowId,
    batchId,
    r: { ...receipt(logs.map((l, n) => ({ ...l, logIndex: n }) as Log)), transactionIndex: 0 },
    transaction: {
      to: m.clearinghouse,
      from: solver,
      input: encodeFunctionData({ abi: pairClearinghouseAbi, functionName: "executeSingle", args: [i, "0xbeef", plan] }),
      hash: tx,
      blockHash: block,
      transactionIndex: 0,
    },
  };
}
const normalizeResumed = (o?: Resumed) => {
  const { r, transaction } = resumedSingle(o);
  const result = normalizeReceipt(m, manifest.sourceRevision, r, transaction);
  if (!result.ok) throw Error(JSON.stringify(result.errors));
  return result.value;
};

describe("a settlement that resumes a flow", () => {
  test("1. sold excludes the flow part, the scaled residual and the pro rata minimum reconcile", () => {
    const value = normalizeResumed();
    expect(value.kind).toBe("single");
    expect(value.reconciliation).toEqual({ status: "reconciled", missing: [] });
    expect(value.legs[0]).toMatchObject({ sold: "3", residualBuy: "6", flowSell: "2", flowBuy: "5" });
    const decoded = decodeSettlementReceipt(m, resumedSingle().r);
    expect(decoded.ok && decoded.value.legs[0]).toMatchObject({ sold: 3n, flowSell: 2n, flowBuy: 5n });
  });
  test("2. FlowSettled.flowSell different from FlowClosed.sold is rejected", () => {
    const changed = { flowSettled: { flowSell: 1n, flowBuy: 5n } };
    expect(decodeSettlementReceipt(m, resumedSingle(changed).r).ok).toBe(false);
    const value = normalizeResumed(changed);
    expect(value.kind).toBe("fragment");
    expect(value.reconciliation.missing).toContain("flow-closed-mismatch");
  });
  test("3. sold equal to sellAmount while flowSell is positive is rejected", () => {
    const value = normalizeResumed({ settled: { sold: 5n, residualSell: 5n, residualBuy: 10n } });
    expect(value.kind).toBe("single");
    expect(value.reconciliation).toEqual({ status: "partial", missing: ["settlement-calldata-mismatch"] });
  });
  test("4. the pro rata minimum missed by one atom is rejected; met exactly, it reconciles", () => {
    // flowBuy 5 + residual 6 = 11 meets a minimum of 11, but the rest of the leg owes ceil(11 * 3 / 5) = 7.
    expect(normalizeResumed({ minBuyAmount: 10n }).reconciliation.status).toBe("reconciled");
    expect(normalizeResumed({ minBuyAmount: 11n }).reconciliation)
      .toEqual({ status: "partial", missing: ["settlement-calldata-mismatch"] });
  });
  test("5. a FlowSettled with a foreign batch id is rejected", () => {
    const changed = { flowSettled: { flowSell: 2n, flowBuy: 5n, batchId: id } };
    expect(decodeSettlementReceipt(m, resumedSingle(changed).r).ok).toBe(false);
    const value = normalizeResumed(changed);
    expect(value.kind).toBe("fragment");
    expect(value.reconciliation.status).toBe("partial");
  });
  test("6. a missing FlowClosed is reported as partial", () => {
    const value = normalizeResumed({ flowClosed: null });
    expect(value.reconciliation.status).toBe("partial");
    expect(value.reconciliation.missing).toContain("flow-closed-mismatch");
  });
  test("a FlowClosed whose id is not the intent's FlowIntent digest does not reconcile", () => {
    const value = normalizeResumed({ flowClosed: { flowId: id, sold: 2n, bought: 5n, lossQuote: 1n } });
    expect(value.reconciliation).toEqual({ status: "partial", missing: ["settlement-calldata-mismatch"] });
  });
  test("a resume whose flow filled nothing still carries zero flow amounts", () => {
    const value = normalizeResumed({
      flowClosed: { sold: 0n, bought: 0n, lossQuote: 0n },
      flowSettled: { flowSell: 0n, flowBuy: 0n },
      settled: { sold: 5n, residualSell: 5n, residualBuy: 10n },
      charged: 1n,
    });
    expect(value.reconciliation).toEqual({ status: "reconciled", missing: [] });
    expect(value.legs[0]).toMatchObject({ flowSell: "0", flowBuy: "0", sold: "5" });
  });
  test("a settlement without a flow keeps its legs free of flow fields", () => {
    const { r, transaction } = directSingleFixture();
    const result = normalizeReceipt(m, manifest.sourceRevision, r, transaction);
    expect(result.ok && Object.keys(result.value.legs[0]!)).not.toContain("flowSell");
  });
});

describe("flow receipts: open, fill and close", () => {
  const vault = m.vaults[0].vault, wire = flowIntent();
  const flowId = hashFlowIntent(wire, flowDomain);
  const openInput = encodeFunctionData({
    abi: pairClearinghouseAbi,
    functionName: "openFlow",
    args: [{
      ...wire,
      nonce: 8n,
      positionEpoch: 2n,
      validAfter: 0n,
      deadline: 9999999999n,
      sellAmount: 5n,
      minBuyAmount: 10n,
      minLiquidity: 100n,
      maxActionCostQuote: 50n,
      maxExplicitFeeQuote: 1n,
      minPriceWad: 2n * 10n ** 18n,
      maxPriceWad: 2n * 10n ** 18n,
    }, "0xbeef"],
  });
  const binding = (to: Address, input: Hex) => ({ to, from: solver, input, hash: tx, blockHash: block, transactionIndex: 0 });
  const mined = (logs: Omit<Log, "logIndex">[]) => ({
    ...receipt(logs.map((l, n) => ({ ...l, logIndex: n }) as Log)),
    transactionIndex: 0,
  });
  const order = { vault, sellToken0: true, limitPriceWad: 2n * 10n ** 18n, deadline: 9999999999n };
  const openLogs = (chFlowId: Hash = flowId) => [
    transfer(m.currencies[0], vault, m.manager, 5n, 0),
    event(vennorHookAbi, m.hook, "OrderPosted", order, 0),
    event(strategyVaultAbi, vault, "FlowOpened", {
      flowId,
      sellToken0: true,
      amount: 5n,
      limitPriceWad: order.limitPriceWad,
      deadline: order.deadline,
    }, 0),
    event(pairClearinghouseAbi, m.clearinghouse, "FlowOpened", {
      flowId: chFlowId,
      vault,
      nonce: 8n,
      priceWad: 2n * 10n ** 18n,
    }, 0),
  ];

  test("flow-open binds both FlowOpened events, the posted order and the FlowIntent digest of the calldata", () => {
    const r = normalizeReceipt(m, manifest.sourceRevision, mined(openLogs()), binding(m.clearinghouse, openInput));
    expect(r.ok && r.value.kind).toBe("flow-open");
    expect(r.ok && r.value.reconciliation).toEqual({ status: "reconciled", missing: [] });
    expect(r.ok && r.value.vaults).toEqual([vault]);
    expect(r.ok && r.value.events.filter((e) => e.name === "FlowOpened").map((e) => e.address))
      .toEqual([vault, m.clearinghouse]);
    const foreign = normalizeReceipt(m, manifest.sourceRevision, mined(openLogs(id)), binding(m.clearinghouse, openInput));
    expect(foreign.ok && foreign.value.kind).toBe("fragment");
    expect(foreign.ok && foreign.value.reconciliation.missing).toContain("flow-open-mismatch");
    const unbound = normalizeReceipt(m, manifest.sourceRevision, mined(openLogs()));
    expect(unbound.ok && unbound.value.kind).toBe("flow-open");
    expect(unbound.ok && unbound.value.reconciliation.missing).toEqual(["flow-open-calldata"]);
    const noOrder = normalizeReceipt(m, manifest.sourceRevision, mined(openLogs().filter((_, n) => n !== 1)),
      binding(m.clearinghouse, openInput));
    expect(noOrder.ok && noOrder.value.kind).toBe("fragment");
  });
  test("flow-fill: a swap through any router whose hook fills a registered vault's order", () => {
    const router = "0x00000000000000000000000000000000000000aa" as Address;
    const r = normalizeReceipt(m, manifest.sourceRevision,
      mined([event(vennorHookAbi, m.hook, "OrderFilled", { vault, sold: 2n, bought: 5n }, 0)]),
      binding(router, "0x12345678"));
    expect(r.ok && r.value.kind).toBe("flow-fill");
    expect(r.ok && r.value.reconciliation.status).toBe("reconciled");
    expect(r.ok && r.value.vaults).toEqual([vault]);
    expect(r.ok && r.value.events[0]).toMatchObject({ name: "OrderFilled", address: m.hook, args: { sold: "2" } });
  });
  test("flow-close: closeFlow with the vault's FlowClosed and the hook's OrderCleared", () => {
    const close = encodeFunctionData({ abi: strategyVaultAbi, functionName: "closeFlow" });
    const logs = [
      event(vennorHookAbi, m.hook, "OrderCleared", { vault }, 0),
      transfer(m.currencies[0], m.manager, vault, 3n, 0),
      event(strategyVaultAbi, vault, "FlowClosed", { flowId, sold: 2n, bought: 5n, lossQuote: 0n }, 0),
    ];
    const r = normalizeReceipt(m, manifest.sourceRevision, mined(logs), binding(vault, close));
    expect(r.ok && r.value.kind).toBe("flow-close");
    expect(r.ok && r.value.reconciliation.status).toBe("reconciled");
    const missing = normalizeReceipt(m, manifest.sourceRevision, mined(logs.slice(1)), binding(vault, close));
    expect(missing.ok && missing.value.kind).toBe("fragment");
    expect(missing.ok && missing.value.reconciliation.missing).toContain("flow-close-order-cleared");
  });
  test("a swap without OrderFilled stays an unrelated transaction", () => {
    const router = "0x00000000000000000000000000000000000000aa" as Address;
    const swap = { ...transfer(m.currencies[0], router, m.manager, 7n, 0), address: m.manager };
    const r = normalizeReceipt(m, manifest.sourceRevision, mined([swap]), binding(router, "0x12345678"));
    expect(r).toEqual({ ok: false, errors: [{ code: "unrelated-transaction", path: "logs" }] });
    const opening = normalizeReceipt(m, manifest.sourceRevision,
      mined([swap, event(vennorHookAbi, m.hook, "TradingOpened", { poolId: m.poolId }, 0)]), binding(router, "0x12345678"));
    expect(opening.ok && [opening.value.kind, opening.value.vaults]).toEqual(["lifecycle", []]);
  });
});

test("a paired resume crosses what flow left of each leg and carries flow amounts on the resumed leg only", () => {
  // A's flow sold 2 token0 for 4 token1, so crossing matches A's 3 against B's 10 at price 2: 3 for 6,
  // where the no-flow formula would match 5 for 10. B pays its last 4 token1 to the solver for 2 token0.
  const runtime = (w: Intent) => ({
    ...w,
    positionEpoch: BigInt(w.positionEpoch),
    nonce: BigInt(w.nonce),
    validAfter: BigInt(w.validAfter),
    deadline: BigInt(w.deadline),
    sellAmount: BigInt(w.sellAmount),
    minBuyAmount: BigInt(w.minBuyAmount),
    minLiquidity: BigInt(w.minLiquidity),
    maxActionCostQuote: BigInt(w.maxActionCostQuote),
    maxExplicitFeeQuote: BigInt(w.maxExplicitFeeQuote),
    minPriceWad: BigInt(w.minPriceWad),
    maxPriceWad: BigInt(w.maxPriceWad),
  });
  const wireA = { ...flowIntent(10n), maxExplicitFeeQuote: "0" };
  const wireB: Intent = {
    ...wireA,
    vault: m.vaults[1].vault,
    policyHash: m.vaults[1].policyHash,
    sellToken0: false,
    sellAmount: "10",
    minBuyAmount: "5",
  };
  const a = runtime(wireA), b = runtime(wireB), p = 2n * 10n ** 18n, [A, B] = [a.vault, b.vault];
  const plan = { enableCross: true, residualBuyA: 7n, residualBuyB: 2n, feeAQuote: 0n, feeBQuote: 0n };
  const inputs = getAbiItem({ abi: pairClearinghouseAbi, name: "execute" }).inputs;
  const batchId = keccak256(encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes32" }, inputs[0], inputs[1], inputs[4], { type: "address" }],
    [0, domainSeparator({ domain: flowDomain }), a, b, plan, solver],
  ));
  const settled = (vault: Address, sold: bigint, ms: bigint, mb: bigint, rs: bigint, rb: bigint, after: [bigint, bigint]) =>
    event(pairClearinghouseAbi, m.clearinghouse, "VaultSettled", {
      batchId,
      vault,
      nonce: 8n,
      sold,
      matchedSell: ms,
      matchedBuy: mb,
      residualSell: rs,
      residualBuy: rb,
      explicitFeeQuote: 0n,
      chargedCostQuote: 0n,
      before0: 20n,
      before1: 40n,
      after0: after[0],
      after1: after[1],
      liquidity: 123n,
    }, 0);
  const session = (vault: Address) =>
    event(strategyVaultAbi, vault, "SessionFinished", {
      batchId,
      chargedCostQuote: 0n,
      remainingBudgetQuote: 2000n,
      positionEpoch: 3n,
    }, 0);
  const logs = (flowSell: bigint) => [
    event(vennorHookAbi, m.hook, "OrderCleared", { vault: A }, 0),
    transfer(m.currencies[1], m.manager, A, 4n, 0),
    event(strategyVaultAbi, A, "FlowClosed", { flowId: hashFlowIntent(wireA, flowDomain), sold: 2n, bought: 4n, lossQuote: 0n }, 0),
    event(pairClearinghouseAbi, m.clearinghouse, "FlowSettled", { batchId, vault: A, flowSell, flowBuy: 4n }, 0),
    transfer(m.currencies[0], A, B, 3n, 0),
    transfer(m.currencies[1], B, A, 6n, 0),
    transfer(m.currencies[0], solver, B, 2n, 0),
    transfer(m.currencies[1], B, solver, 4n, 0),
    session(A),
    settled(A, 3n, 3n, 6n, 0n, 0n, [17n, 46n]),
    session(B),
    settled(B, 10n, 6n, 3n, 4n, 2n, [25n, 30n]),
    event(pairClearinghouseAbi, m.clearinghouse, "BatchSettled", {
      batchId,
      solver,
      priceWad: p,
      matched0: 3n,
      matched1: 6n,
      crossingEnabled: true,
    }, 0),
  ].map((l, n) => ({ ...l, logIndex: n }) as Log);
  const input = encodeFunctionData({ abi: pairClearinghouseAbi, functionName: "execute", args: [a, b, "0xaa", "0xbb", plan] });
  const normalize = (flowSell: bigint) =>
    normalizeReceipt(m, manifest.sourceRevision, { ...receipt(logs(flowSell)), transactionIndex: 0 }, {
      to: m.clearinghouse,
      from: solver,
      input,
      hash: tx,
      blockHash: block,
      transactionIndex: 0,
    });
  const result = normalize(2n);
  expect(result.ok && result.value.kind).toBe("paired");
  expect(result.ok && result.value.reconciliation).toEqual({ status: "reconciled", missing: [] });
  expect(result.ok && result.value.legs[0]).toMatchObject({ sold: "3", matchedSell: "3", flowSell: "2", flowBuy: "4" });
  expect(result.ok && Object.keys(result.value.legs[1]!)).not.toContain("flowSell");
  const mismatch = normalize(1n);
  expect(mismatch.ok && mismatch.value.reconciliation.missing).toContain("flow-closed-mismatch");
});
