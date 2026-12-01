// Run only inside scripts/rehearse_deployment.py's disposable fixture chain.
// Arguments: <loopback RPC URL> <seeded manifest> [evidence output, default <manifest>.flow.json]
import {
  hashFlowIntent,
  normalizeReceipt,
  pairClearinghouseAbi,
  readFlow,
  readFlowState,
  readSettlementReceipt,
  strategyVaultAbi,
  toRuntimeIntent,
  vennorHookAbi,
  withGasMargin,
} from "@vennor/sdk";
import { type Address, decodeEventLog, type Hash, maxUint256, parseAbi, type TransactionReceipt } from "viem";
import { hashRecord } from "../src/hash";
import { RpcIndexSource } from "../src/index-source";
import { ReceiptIndex } from "../src/indexer";
import type { QueueRules } from "../src/queue";
import { routeOnce } from "../src/router";
import { localRFQModel, localRFQProvider } from "../fixtures/local-rfq";
import { localContext } from "./local-context";

const [url, file, output] = process.argv.slice(2);
const { client, wallet, testClient, mined, accounts, d, manifest, solver, store, chain, authorizeInventory } =
  await localContext(url, file, true);
const vault = d.vaults[0];
const swapper = accounts[7];
const band = "100";
// Loopback has no outside market: the fixture's stated creation price stands in for it, never the hook's read.
const outsidePriceWad = String(BigInt(manifest.initialSqrtPriceX96) ** 2n * 10n ** 18n >> 192n);
const validForSeconds = "60";
const MIN_SQRT_PRICE = 4295128739n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
const swapAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }",
  "struct TestSettings { bool takeClaims; bool settleUsingBurn; }",
  "function swap(PoolKey key, SwapParams params, TestSettings testSettings, bytes hookData) payable returns (int256)",
]);
const tokenAbi = parseAbi([
  "function mint(address,uint256)",
  "function approve(address,uint256) returns(bool)",
]);
const key = {
  currency0: d.currencies[0],
  currency1: d.currencies[1],
  fee: d.fee,
  tickSpacing: d.tickSpacing,
  hooks: d.hook,
};

function fail(message: string): never {
  throw Error("flow rehearsal: " + message);
}
async function advance(seconds: bigint) {
  await testClient.setNextBlockTimestamp({ timestamp: (await client.getBlock()).timestamp + seconds });
  await testClient.mine({ blocks: 1 });
}
function hookEvents(receipt: TransactionReceipt) {
  return receipt.logs.flatMap((log) => {
    if (log.address.toLowerCase() !== d.hook.toLowerCase()) return [];
    try {
      return [decodeEventLog({ abi: vennorHookAbi, topics: log.topics, data: log.data, strict: true })];
    } catch {
      return [];
    }
  });
}
async function normalized(receipt: TransactionReceipt) {
  const tx = await client.getTransaction({ hash: receipt.transactionHash });
  const value = normalizeReceipt(d, manifest.sourceRevision, { ...receipt, chainId: d.chainId }, tx);
  if (!value.ok) fail("receipt did not normalize: " + JSON.stringify(value.errors));
  return value.value;
}
async function head() {
  const b = await client.getBlock();
  return { number: b.number, hash: b.hash };
}

const artifact = await Bun.file(new URL("../../out/PoolSwapTest.sol/PoolSwapTest.json", import.meta.url)).json();
const deployed = await mined(
  wallet.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args: [d.manager],
    account: accounts[0],
  }),
);
const router = deployed.contractAddress as Address;
for (const currency of d.currencies) {
  await mined(wallet.writeContract({
    account: accounts[0],
    address: currency,
    abi: tokenAbi,
    functionName: "mint",
    args: [swapper, 10n ** 30n],
  }));
  await mined(wallet.writeContract({
    account: swapper,
    address: currency,
    abi: tokenAbi,
    functionName: "approve",
    args: [router, maxUint256],
  }));
}
/** Exact input, sent at a fresh estimate of the same call: the estimate includes a fill when one is due. */
async function swap(zeroForOne: boolean, amountIn: bigint) {
  const request = {
    account: swapper,
    address: router,
    abi: swapAbi,
    functionName: "swap",
    args: [
      key,
      {
        zeroForOne,
        amountSpecified: -amountIn,
        sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n,
      },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
    ],
  } as const;
  const gas = await client.estimateContractGas(request);
  const receipt = await mined(wallet.writeContract({ ...request, gas }));
  return { receipt, gas, events: hookEvents(receipt) };
}
async function fill(amountIn: bigint) {
  const filled = await swap(false, amountIn);
  const fills = filled.events.filter((e) => e.eventName === "OrderFilled");
  if (fills.length !== 1 || (fills[0].args as { vault: Address }).vault.toLowerCase() !== vault.vault.toLowerCase()) {
    fail("expected one OrderFilled for the resting vault, got " + fills.length);
  }
  const { sold, bought } = fills[0].args as { sold: bigint; bought: bigint };
  if ((await normalized(filled.receipt)).kind !== "flow-fill") fail("fill receipt kind");
  return {
    transactionHash: filled.receipt.transactionHash,
    blockNumber: String(filled.receipt.blockNumber),
    gasEstimate: String(filled.gas),
    gasUsed: String(filled.receipt.gasUsed),
    sold,
    bought,
  };
}
async function rest(label: string) {
  const signed = await authorizeInventory(
    0,
    validForSeconds,
    "FlowIntent",
    band,
    d.referenceSource === "hook" ? outsidePriceWad : undefined,
  );
  const intent = signed.decision.intent!;
  if (!intent.sellToken0 || signed.signed.primaryType !== "FlowIntent") fail(label + ": expected a token0 FlowIntent");
  const flowId = hashFlowIntent(intent, d.domain);
  if (signed.signed.digest !== flowId) fail(label + ": FlowIntent digest");
  const request = {
    account: solver,
    address: d.clearinghouse,
    abi: pairClearinghouseAbi,
    functionName: "openFlow",
    args: [toRuntimeIntent(intent), signed.signature],
  } as const;
  const { result } = await client.simulateContract(request);
  if (result !== flowId) fail(label + ": simulated flow id");
  const receipt = await mined(wallet.writeContract({ ...request, gas: withGasMargin(await client.estimateContractGas(request)) }));
  const opened = await normalized(receipt);
  if (opened.kind !== "flow-open" || opened.reconciliation.status !== "reconciled") {
    fail(label + ": open receipt " + opened.kind + " " + opened.reconciliation.missing.join(","));
  }
  const openedAt = BigInt(await client.readContract({
    address: d.hook,
    abi: vennorHookAbi,
    functionName: "openedAt",
    blockHash: receipt.blockHash,
  }));
  const openTimestamp = (await client.getBlock({ blockHash: receipt.blockHash })).timestamp;
  if (openedAt === 0n || BigInt(intent.validAfter) <= openedAt || openTimestamp <= openedAt) {
    fail(label + ": flow not opened after the opening second");
  }
  const opening = { openedAt: String(openedAt), validAfter: intent.validAfter, openTimestamp: String(openTimestamp) };
  return { ...signed, intent, flowId, receipt, opening };
}
const amount = (v: { sold: bigint; bought: bigint }) => ({ sold: String(v.sold), bought: String(v.bought) });

async function rehearse() {
  if (d.referenceSource !== "hook") console.warn("Reference source is " + d.referenceSource + ", not the hook.");
  const deploymentBlock = await client.getBlock({ blockHash: d.blockHash });

  // 1 and 2: localContext sent each curator's approveOpen, activated both vaults and waited out the interval.
  // 3: the first swap opens trading.
  const opening = await swap(true, 10n ** 15n);
  if (!opening.events.some((e) => e.eventName === "TradingOpened")) fail("first swap did not open trading");
  // 4: a FlowIntent is valid only after the opening second.
  await advance(1n);

  // 5 and 6: sign the FlowIntent through the bounded signer, then open it.
  const first = await rest("first flow");
  // 7: two public swaps against the resting order.
  const fills = [await fill(300n * 10n ** 6n), await fill(300n * 10n ** 6n)];

  // 8: reconcile the window from logs with the pinned state.
  const pin = await head();
  const window = await readFlow(client, d, vault.vault, first.flowId, first.receipt.blockNumber, pin);
  const state = await readFlowState(client, d, vault.vault, { blockHash: pin.hash });
  const filledSell = fills.reduce((n, f) => n + f.sold, 0n), filledBuy = fills.reduce((n, f) => n + f.bought, 0n);
  if (
    window.fills.length !== 2 || window.filledSell !== filledSell || window.filledBuy !== filledBuy ||
    window.ended || !state.flow.open || state.flow.id !== first.flowId || state.sold !== filledSell
  ) fail("readFlow and readFlowState do not reconcile with the fills");

  // 9a: the curator's second signature, over the plain Intent, lets the router resume with a solver remainder.
  const resumeSnapshot = await chain.snapshot(vault.vault);
  const resume = await first.signer.authorize(first.decision, resumeSnapshot);
  if (resume.primaryType !== "Intent") fail("resume authorization type");
  const rules: QueueRules = {
    priority: "ready-at-then-request-id",
    modelDigest: hashRecord(localRFQModel(15n, 30000)),
    maxMatchWaitMs: "10000",
    submissionMarginMs: "2000",
    byConfig: {
      [first.config.configHash]: {
        minPairGainQuote: "1",
        maxAllInCostQuote: "10000000",
        requiredAlternativeVenues: [],
      },
    },
  };
  const stored = store.getDecision(first.decision.decisionId);
  if (stored?.status !== "signed" || stored.primaryType !== "FlowIntent") fail("stored FlowIntent decision");
  const time = new Date(Number((await client.getBlock()).timestamp) * 1000).toISOString();
  const choice = await routeOnce(
    client,
    manifest,
    [{ decision: first.decision, signature: resume.signature }],
    solver,
    { rules, configHash: hashRecord(rules), decisionHashes: { [first.decision.requestId!]: stored.decisionHash } },
    localRFQProvider({ client, spreadBps: 15n, ttlMs: 30000 }),
    { now: () => time },
  );
  if (choice.kind !== "ready" || choice.mode !== "single") fail("resume not routed singly: " + JSON.stringify(choice));
  if (!choice.reasons?.includes("flow-resume-single")) fail("resume reason missing");
  // The hook's read() costs more in a block it has not marked, so an estimate taken in the block of the last
  // fill can be short when the settlement lands one block later: send with a margin.
  const resumeEstimate = await client.estimateGas({ account: solver, to: choice.simulation.to, data: choice.simulation.data });
  const resumeGasLimit = withGasMargin(resumeEstimate);
  const settledTx = await mined(
    wallet.sendTransaction({ account: solver, to: choice.simulation.to, data: choice.simulation.data, gas: resumeGasLimit }),
  );
  const settled = await readSettlementReceipt(client, d, settledTx.transactionHash);
  if (!settled.ok || settled.value.mode !== "single") fail("resume receipt");
  const leg = settled.value.legs[0];
  if (
    leg.flowSell !== filledSell || leg.flowBuy !== filledBuy || leg.residualSell === 0n ||
    leg.sold + filledSell !== BigInt(first.intent.sellAmount) || leg.flowId !== first.flowId
  ) fail("resumed settlement does not carry the flow");
  const settledWindow = await readFlow(client, d, vault.vault, first.flowId, window, await head());
  if (settledWindow.ended?.kind !== "settled") fail("flow window did not end settled");

  // 9b: a second flow, filled once and closed by its curator.
  await advance(BigInt(vault.policy.minRebalanceInterval) + 5n);
  const second = await rest("second flow");
  const secondFill = await fill(200n * 10n ** 6n);
  const closeRequest = {
    account: vault.curator,
    address: vault.vault,
    abi: strategyVaultAbi,
    functionName: "closeFlow",
  } as const;
  const closing = await mined(
    wallet.writeContract({ ...closeRequest, gas: withGasMargin(await client.estimateContractGas(closeRequest)) }),
  );
  if ((await normalized(closing)).kind !== "flow-close") fail("close receipt kind");
  const closedWindow = await readFlow(client, d, vault.vault, second.flowId, second.receipt.blockNumber, await head());
  if (closedWindow.ended?.kind !== "closed" || closedWindow.ended.sold !== secondFill.sold) fail("closed window");

  // The public index follows both flows to their ends.
  const index = new ReceiptIndex(":memory:", {
    chainId: d.chainId,
    startBlock: deploymentBlock.number,
    deploymentHash: d.blockHash,
    clearinghouse: d.clearinghouse,
    confirmations: 1,
  });
  try {
    await index.sync(new RpcIndexSource(client, d, manifest.sourceRevision));
    const firstRow = index.request(vault.vault, first.intent.nonce);
    const secondRow = index.request(vault.vault, second.intent.nonce);
    const filledEvents = index.events({ limit: 500 }).filter((e) => e.name === "OrderFilled").length;
    if (firstRow?.status !== "settled" || secondRow?.status !== "closed" || filledEvents !== 3) {
      fail("index statuses " + firstRow?.status + ", " + secondRow?.status + ", fills " + filledEvents);
    }
  } finally {
    index.close();
  }

  // 10: evidence.
  const evidence = {
    environment: "local Anvil, test assets, PoolSwapTest router, disposable curator, solver and swapper",
    sourceRevision: manifest.sourceRevision,
    sourceDirty: manifest.sourceDirty,
    chainId: d.chainId,
    clearinghouse: d.clearinghouse,
    hook: d.hook,
    referenceSource: d.referenceSource,
    ...(d.referenceSource === "hook" ? { syntheticOutsidePriceWad: outsidePriceWad } : {}),
    vault: vault.vault,
    router,
    opening: { transactionHash: opening.receipt.transactionHash, gasEstimate: String(opening.gas) },
    first: {
      flowId: first.flowId,
      nonce: first.intent.nonce,
      sellAmount: first.intent.sellAmount,
      openTransaction: first.receipt.transactionHash,
      ...first.opening,
      fills: fills.map((f) => ({ ...f, ...amount(f) })),
      resumeDigest: resume.digest,
      resumePrimaryType: resume.primaryType,
      settlement: {
        transactionHash: settledTx.transactionHash,
        gasEstimate: String(resumeEstimate),
        gasLimit: String(resumeGasLimit),
        gasUsed: String(settledTx.gasUsed),
        sold: String(leg.sold),
        flowSell: String(leg.flowSell),
        flowBuy: String(leg.flowBuy),
        residualSell: String(leg.residualSell),
        residualBuy: String(leg.residualBuy),
        chargedCostQuote: String(leg.chargedCostQuote),
      },
      routeReasons: choice.reasons,
    },
    second: {
      flowId: second.flowId,
      nonce: second.intent.nonce,
      openTransaction: second.receipt.transactionHash,
      ...second.opening,
      fill: { ...secondFill, ...amount(secondFill) },
      closeTransaction: closing.transactionHash,
    },
  };
  const target = output ?? file.replace(/(\.json)?$/, ".flow.json");
  await Bun.write(target, JSON.stringify(evidence, null, 2) + "\n");
  console.log(
    "Flow opened, filled twice at fresh estimates and resumed with a solver remainder; a second flow closed by its curator. Indexed statuses settled and closed.",
  );
}
try {
  await rehearse();
} finally {
  store.close();
}
