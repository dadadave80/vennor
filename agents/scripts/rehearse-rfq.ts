// Only the local rehearsal submits transactions. The reusable router returns privately simulated calldata.
import {
  pairClearinghouseAbi,
  readSettlementReceipt,
  strategyVaultAbi,
  toRuntimeIntent,
  type UTC,
  verifyDeployment,
} from "@vennor/sdk";
import { parseAbi } from "viem";
import { hashRecord } from "../src/hash";
import { type QueueRules } from "../src/queue";
import { reconcileNonce, routeOnce, type RouteProvider } from "../src/router";
import { localRFQModel, localRFQProvider } from "../fixtures/local-rfq";
import { awaitExecution } from "../src/routing-loop";
import { localContext, mockOperators } from "./local-context";
import { captureLifecycle } from "./capture-lifecycle";

const [url, file, scenario] = process.argv.slice(2);
const { client, wallet, store, solver, d, manifest, testClient, mined, accounts, authorizeInventory } =
  await localContext(url, file, true);
const iso = (ms: bigint): UTC => new Date(Number(ms)).toISOString();
async function advanceTo(timestamp: bigint) {
  await testClient.setNextBlockTimestamp({ timestamp });
  await testClient.mine({ blocks: 1 });
}
async function rehearse() {
  const [a, b] = await Promise.all([authorizeInventory(0), authorizeInventory(1)]);
  const limits = { minPairGainQuote: "1", maxAllInCostQuote: "10000000", requiredAlternativeVenues: [] };
  const rules: QueueRules = {
    priority: "ready-at-then-request-id",
    modelDigest: hashRecord(localRFQModel(15n, 30000)),
    maxMatchWaitMs: "10000",
    submissionMarginMs: "2000",
    byConfig: { [a.config.configHash]: limits, [b.config.configHash]: limits },
  };
  const policy = { rules, configHash: hashRecord(rules) };
  const fixture = localRFQProvider({ client, spreadBps: 15n, ttlMs: 30000 });
  type QuoteObservation = Awaited<ReturnType<RouteProvider>> & { phase: string; now: UTC };
  const calls: QuoteObservation[] = [];
  const provider: RouteProvider = async (query) => {
    const reply = await fixture(query);
    calls.push({ phase: query.phase, now: query.now, ...structuredClone(reply) });
    return reply;
  };
  async function choose(legs: (typeof a)[]) {
    const time = iso(1000n * (await client.getBlock()).timestamp);
    const decisionHashes = Object.fromEntries(legs.map(({ decision }) => {
      const stored = store.getDecision(decision.decisionId);
      if (stored?.status !== "signed") throw Error("missing authorized decision");
      return [decision.requestId!, stored.decisionHash];
    }));
    return routeOnce(
      client,
      manifest,
      legs.map(({ decision, signature }) => ({ decision, signature })),
      solver,
      { ...policy, decisionHashes },
      provider,
      { now: () => time },
    );
  }
  async function settle(choice: Awaited<ReturnType<typeof choose>>, mode: "single" | "paired") {
    if (choice.kind !== "ready" || choice.mode !== mode) {
      throw Error(
        "expected " + mode + "; got " + (choice.kind === "ready" ? choice.mode : JSON.stringify(choice)),
      );
    }
    const tx = choice.simulation;
    if (
      tx.account.toLowerCase() !== solver.toLowerCase() ||
      tx.to.toLowerCase() !== d.clearinghouse.toLowerCase()
    ) throw Error("wrong simulated sender/recipient");
    const minedTx = await mined(
      wallet.sendTransaction({ account: solver, to: tx.to, data: tx.data, gas: 8_000_000n }),
    );
    const decoded = await readSettlementReceipt(client, d, minedTx.transactionHash);
    if (!decoded.ok || decoded.value.mode !== mode || decoded.value.batchId !== tx.batchId) {
      throw Error("receipt does not match prepared fill");
    }
    const inclusionTime = (await client.getBlock({ blockHash: minedTx.blockHash })).timestamp;
    return {
      mode,
      reasons: choice.reasons,
      inclusionTime: String(inclusionTime),
      requestIds: choice.requestIds,
      quoteIds: choice.quoteIds,
      transactionHash: minedTx.transactionHash,
      blockHash: minedTx.blockHash,
      solver: decoded.value.solver,
      legs: decoded.value.legs.map((l) => ({
        vault: l.vault,
        nonce: String(l.nonce),
        matchedSell: String(l.matchedSell),
        matchedBuy: String(l.matchedBuy),
        residualSell: String(l.residualSell),
        residualBuy: String(l.residualBuy),
        chargedCostQuote: String(l.chargedCostQuote),
      })),
    };
  }
  const pair = await settle(await choose([b, a]), "paired");
  if (
    !pair.legs.every((l) => BigInt(l.matchedSell) > 0n) || !pair.legs.some((l) => BigInt(l.residualSell) > 0n)
  ) throw Error("expected partial crossing");
  const afterFill = await choose([a, b]);
  if (afterFill.kind !== "reject" || afterFill.reasonCode !== "nonce-consumed") {
    throw Error("consumed requests reconsidered");
  }

  await advanceTo((await client.getBlock()).timestamp + 65n);
  const [next, unused] = await Promise.all([authorizeInventory(0), authorizeInventory(1)]);
  let now = iso((await client.getBlock()).timestamp * 1000n);
  const wakes: UTC[] = [];
  const terminal = await awaitExecution(() => choose([next]), rules, {
    now: () => now,
    async waitUntil(time) {
      wakes.push(time);
      await advanceTo((BigInt(Date.parse(time)) + 999n) / 1000n);
      now = iso((await client.getBlock()).timestamp * 1000n);
    },
  });
  if (
    !wakes.length || Date.parse(now) - Date.parse(next.decision.readyAt!) !== Number(rules.maxMatchWaitMs)
  ) {
    throw Error("expected a bounded wait to the configured cutoff");
  }
  const single = await settle(terminal, "single");
  if (
    BigInt(single.legs[0].matchedSell) !== 0n ||
    single.legs[0].residualSell !== next.decision.intent!.sellAmount
  ) throw Error("fallback quantity mismatch");
  if (
    (BigInt(next.decision.intent!.deadline) - BigInt(single.inclusionTime)) * 1000n <
      BigInt(rules.submissionMarginMs)
  ) throw Error("standalone missed inclusion margin");
  if (
    !calls.some((q) =>
      q.phase === "fresh-single" &&
      single.quoteIds.every((id) => q.quotes.some((quote) => quote.quoteId === id))
    )
  ) throw Error("standalone quote was not refreshed");
  if (scenario === "--lifecycle") {
    await captureLifecycle({client,wallet,manifest,solver,deployment:d,file,pair:pair.transactionHash,single:single.transactionHash});
    return;
  }
  const cancellation = await mined(
    wallet.writeContract({
      account: accounts[2],
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "cancelNonce",
      args: [d.vaults[1].vault, BigInt(unused.decision.intent!.nonce)],
      gas: 200000n,
    }),
  );
  const afterCancel = await choose([unused]);
  if (afterCancel.kind !== "reject" || afterCancel.reasonCode !== "nonce-consumed") {
    throw Error("cancelled request reconsidered");
  }
  // A different funded solver can use the same authorization while our router is idle.
  const rival = accounts[6], fund = accounts[0];
  const competitor = await authorizeInventory(1);
  const intent = competitor.decision.intent!;
  const tokenAbi = parseAbi([
    "function mint(address,uint256)",
    "function approve(address,uint256) returns(bool)",
  ]);
  const buyToken = intent.sellToken0 ? d.currencies[1] : d.currencies[0];
  const amount = BigInt(intent.minBuyAmount);
  await mined(
    wallet.writeContract({
      account: fund,
      address: buyToken,
      abi: tokenAbi,
      functionName: "mint",
      args: [rival, amount],
    }),
  );
  await mined(
    wallet.writeContract({
      account: rival,
      address: buyToken,
      abi: tokenAbi,
      functionName: "approve",
      args: [d.clearinghouse, amount],
    }),
  );
  const sameBlockExit = scenario === "--with-exit";
  if (sameBlockExit) await testClient.setAutomine(false);
  let exitHash;
  const fillHash = await wallet.writeContract({
    account: rival,
    address: d.clearinghouse,
    abi: pairClearinghouseAbi,
    ...(sameBlockExit ? { gasPrice: 10_000_000_000n } : {}),
    functionName: "executeSingle",
    args: [toRuntimeIntent(intent), competitor.signature, { residualBuy: amount, feeQuote: 0n }],
    gas: 8_000_000n,
  });
  if (sameBlockExit) {
    const lp = accounts[4];
    const shares = await client.readContract({
      address: intent.vault,
      abi: strategyVaultAbi,
      functionName: "balanceOf",
      args: [lp],
    });
    exitHash = await wallet.writeContract({
      account: lp,
      address: intent.vault,
      abi: strategyVaultAbi,
      functionName: "exit",
      args: [shares / 2n, lp, 0n, 0n],
      gas: 8_000_000n,
      gasPrice: 2_000_000_000n,
    });
    await testClient.mine({ blocks: 1 });
    await testClient.setAutomine(true);
  }
  const otherFill = await mined(Promise.resolve(fillHash));
  if (exitHash) {
    const exit = await mined(Promise.resolve(exitHash));
    if (exit.blockHash !== otherFill.blockHash || exit.transactionIndex <= otherFill.transactionIndex) {
      throw Error("exit did not follow settlement in the same block");
    }
  }
  const decoded = await readSettlementReceipt(client, d, otherFill.transactionHash);
  if (!decoded.ok || decoded.value.solver.toLowerCase() !== rival.toLowerCase()) {
    throw Error("different solver receipt missing");
  }
  const verified = await verifyDeployment(client, manifest);
  if (!verified.ok) throw Error("deployment drifted");
  const reconciled = await reconcileNonce(client, verified.value, intent);
  const afterOtherSolver = await choose([competitor]);
  if (
    reconciled.status !== "consumed" || afterOtherSolver.kind !== "reject" ||
    afterOtherSolver.reasonCode !== "nonce-consumed"
  ) {
    throw Error("queued request survived external fill");
  }
  const evidence = {
    environment: "local Anvil, test assets and oracle, team-operated synthetic RFQ terms",
    sourceRevision: manifest.sourceRevision,
    sourceDirty: manifest.sourceDirty,
    mockOperators: [a, b].map(({ config }, index) => ({
      name: mockOperators[index].name,
      vault: config.vault,
      curator: d.vaults[index].curator,
      targetBaseBps: config.targetBaseBps,
      configHash: config.configHash,
    })),
    chainId: d.chainId,
    clearinghouse: d.clearinghouse,
    policy,
    costModel: localRFQModel(15n, 30000),
    providerCalls: calls,
    pair,
    afterFill,
    standaloneReadyAt: next.decision.readyAt,
    wakes,
    single,
    standaloneDeadline: next.decision.intent!.deadline,
    sameBlockExitHash: exitHash,
    cancellationHash: cancellation.transactionHash,
    afterCancel,
    externalFill: { solver: rival, transactionHash: otherFill.transactionHash, reconciled, afterOtherSolver },
  };
  await Bun.write(file.replace(/(\.json)?$/, ".rfq.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(
    "Partial crossing and timeout standalone settlement mined. Filled and cancelled nonces rejected.",
  );
}
try {
  await rehearse();
} finally {
  store.close();
}
