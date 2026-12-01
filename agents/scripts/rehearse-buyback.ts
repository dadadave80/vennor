// Controlled Anvil terms. The fallback desk and the treasury use separate fixture accounts.
import assert from "node:assert/strict";
import { erc20Abi, parseAbi } from "viem";
import { normalizeReceipt, readSettlementReceipt, simulateSettlement, strategyVaultAbi, verifyDeployment } from "@vennor/sdk";
import { localContext, mockOperators } from "./local-context";

const [url, file] = process.argv.slice(2);
const ctx = await localContext(url, file);
const { client, wallet, d, manifest, solver: treasury, accounts, mined, authorizeInventory } = ctx;
const [base, quote] = d.currencies;
const desk = accounts[6];
const usdc = 10n ** 6n;
const eth = 10n ** 18n;
const gasLimit = 1_600_000n;
const gasPrice = 1_000_000_000n;
const quoteGas = (wei: bigint) => (wei * 2_000n * usdc + eth - 1n) / eth;

try {
  // localContext already funded the treasury. The second wallet can actually deliver the fallback.
  const sellerFallback = 1_997n * usdc;
  await mined(wallet.writeContract({
    account: accounts[0], address: quote, abi: parseAbi(["function mint(address,uint256)"]),
    functionName: "mint", args: [desk, sellerFallback],
  }));
  await mined(wallet.writeContract({
    account: desk, address: quote, abi: erc20Abi, functionName: "approve",
    args: [d.clearinghouse, sellerFallback],
  }));
  // The signed deadline is inclusive. This makes the 30-second quote expire in the EVM too.
  const { decision, signed, config } = await authorizeInventory(0, "29");
  const intent = decision.intent;
  assert(intent && intent.sellToken0 && BigInt(intent.sellAmount) === eth, "expected signed one-base sale");
  assert(BigInt(intent.minBuyAmount) <= sellerFallback, "fallback below curator floor");
  const deployment = await verifyDeployment(client, manifest);
  assert(deployment.ok, "deployment verification failed");
  const leg = { intent, signature: signed.signature };
  const call = (residualBuy: bigint) => ({
    mode: "single" as const, leg, plan: { residualBuy, feeQuote: 0n },
  });
  const fallback = await simulateSettlement(client, deployment.value, call(sellerFallback), desk);
  assert(fallback.ok, "unfunded or invalid fallback simulation");
  const observed = await client.getBlock({ blockHash: fallback.value.blockHash });
  const expiresAt = BigInt(intent.deadline) + 1n;
  assert.equal(expiresAt, observed.timestamp + 30n);

  const buyerOutsideCost = 2_005n * usdc; // synthetic price including all buyer-side outside costs
  const buyerBudget = 2_004n * usdc;
  function evaluate(proceeds: bigint, now: bigint, networkCost: bigint) {
    const buyerSpend = proceeds + networkCost;
    const sellerGain = proceeds - sellerFallback;
    const buyerGain = buyerOutsideCost - buyerSpend;
    const accepted = observed.timestamp <= now && now < expiresAt &&
      proceeds >= BigInt(leg.intent.minBuyAmount) && buyerSpend <= buyerBudget && sellerGain > 0n && buyerGain > 0n;
    return { proceeds, networkCost, buyerSpend, sellerGain, buyerGain, accepted };
  }
  const gasCap = quoteGas(gasLimit * gasPrice);
  const initial = evaluate(2_003n * usdc, observed.timestamp, gasCap);
  const revised = evaluate(1_999n * usdc, observed.timestamp, gasCap);
  assert(initial.sellerGain + initial.buyerGain > 0n && initial.buyerGain < 0n && !initial.accepted);
  assert(revised.accepted && !evaluate(revised.proceeds, expiresAt, gasCap).accepted);
  assert(!evaluate(sellerFallback, observed.timestamp, gasCap).accepted, "seller must also improve");
  const atBudget = buyerBudget - gasCap;
  assert(evaluate(atBudget, observed.timestamp, gasCap).accepted);
  const overBudget = evaluate(atBudget + 1n, observed.timestamp, gasCap);
  assert(overBudget.buyerGain > 0n && !overBudget.accepted, "even a profitable order must respect the budget");
  const proposal = await simulateSettlement(client, deployment.value, call(revised.proceeds), treasury);
  assert(proposal.ok && proposal.value.blockHash === fallback.value.blockHash, "quotes need a common simulation block");

  // Move forward in an isolated fork of this fixture to prove both edges before using the nonce.
  const checkpoint = await ctx.testClient.snapshot();
  for (const timestamp of [expiresAt - 1n, expiresAt]) {
    await ctx.testClient.setNextBlockTimestamp({ timestamp });
    await ctx.testClient.mine({ blocks: 1 });
    const atBoundary = await verifyDeployment(client, manifest);
    assert(atBoundary.ok);
    const trial = await simulateSettlement(client, atBoundary.value, call(revised.proceeds), treasury);
    if (timestamp < expiresAt) assert(trial.ok, "offer should remain live through signed deadline");
    else assert(!trial.ok && trial.errors.some(error => error.detail === "IntentNotLive"), "expired fill should revert in the EVM");
  }
  await ctx.testClient.revert({ id: checkpoint });

  async function buyerBalances(blockNumber: bigint) {
    return Promise.all([base, quote].map(address => client.readContract({
      address, abi: erc20Abi, functionName: "balanceOf", args: [treasury], blockNumber,
    })));
  }
  const before = await buyerBalances(proposal.value.blockNumber);
  const nativeBefore = await client.getBalance({ address: treasury, blockNumber: proposal.value.blockNumber });
  assert(before[1] >= revised.proceeds && nativeBefore >= gasLimit * gasPrice, "treasury lacks funds for signed transaction");
  const head = await client.getBlock();
  assert(head.hash === proposal.value.blockHash && head.timestamp + 1n < expiresAt, "refresh stale quotes");
  const receipt = await mined(wallet.sendTransaction({
    account: treasury, to: proposal.value.to, data: proposal.value.data, gas: gasLimit, gasPrice,
  }));
  const included = await client.getBlock({ blockHash: receipt.blockHash });
  const transaction = await client.getTransaction({ hash: receipt.transactionHash });
  assert.equal(transaction.input, proposal.value.data);
  const normalized = normalizeReceipt(d, manifest.sourceRevision, { ...receipt, chainId: d.chainId }, transaction);
  assert(normalized.ok && normalized.value.reconciliation.status === "reconciled", "calldata, events or ERC-20 transfers disagree");
  assert.equal(normalized.value.legs[0].intentDigest, signed.digest);
  const settled = await readSettlementReceipt(client, d, receipt.transactionHash);
  assert(settled.ok && settled.value.mode === "single" && settled.value.batchId === proposal.value.batchId);
  assert.equal(settled.value.solver.toLowerCase(), treasury.toLowerCase());
  const actual = settled.value.legs[0];
  const position = await client.readContract({
    address: intent.vault, abi: strategyVaultAbi, functionName: "position", blockNumber: receipt.blockNumber,
  });
  assert.equal(position.lower, intent.lower);
  assert.equal(position.upper, intent.upper);
  assert.equal(position.liquidity, actual.liquidity);
  const after = await buyerBalances(receipt.blockNumber);
  const receivedBase = after[0] - before[0], paidQuote = before[1] - after[1];
  assert.equal(receivedBase, BigInt(intent.sellAmount));
  assert.equal(receivedBase, actual.residualSell);
  assert.equal(paidQuote, revised.proceeds);
  assert.equal(paidQuote, actual.residualBuy);
  assert.equal(actual.vault.toLowerCase(), intent.vault.toLowerCase());
  assert.equal(actual.nonce, BigInt(intent.nonce));
  assert.equal(actual.explicitFeeQuote, 0n);
  const networkWei = receipt.gasUsed * receipt.effectiveGasPrice;
  const nativeAfter = await client.getBalance({ address: treasury, blockNumber: receipt.blockNumber });
  assert.equal(nativeBefore - nativeAfter, networkWei);
  const realized = evaluate(paidQuote, included.timestamp, quoteGas(networkWei));
  assert(realized.accepted, "included terms exceeded deadline or budget");

  const report = {
    environment: "Local Anvil; synthetic outside routes; both quoting wallets funded by the fixture.",
    chainId: d.chainId, sourceRevision: manifest.sourceRevision, sourceDirty: manifest.sourceDirty,
    observedBlock: observed.hash, quotedAt: observed.timestamp, expiresAt,
    operator: mockOperators[0].name, curator: d.vaults[0].curator, vault: intent.vault,
    clearinghouse: d.clearinghouse, buyer: treasury, configHash: config.configHash, intentDigest: signed.digest,
    baseToken: base, quoteToken: quote, baseDecimals: 18, quoteDecimals: 6, baseAmount: receivedBase,
    signedMinimumGrossQuote: intent.minBuyAmount, signedDeadline: intent.deadline,
    expiryCheck: { lastValidTimestamp: expiresAt - 1n, firstRejectedTimestamp: expiresAt, revert: "IntentNotLive" },
    sellerFallback: { desk, netQuote: sellerFallback, simulatedBatchId: fallback.value.batchId },
    buyerOutsideCost, buyerBudget, networkPayer: treasury, nativePriceInQuoteAtoms: 2_000n * usdc,
    costs: "Both seller paths charge zero explicit fee. Desk pays fallback gas. Buyer pays selected fill gas. Synthetic buyer outside cost is all-in; pre-funded setup and approvals excluded.",
    initial, revised,
    settlement: { transactionHash: receipt.transactionHash, blockHash: receipt.blockHash, batchId: settled.value.batchId,
      includedAt: included.timestamp, receivedBase, paidQuote, gasUsed: receipt.gasUsed, networkWei,
      realized, chargedCostQuote: actual.chargedCostQuote, positionLiquidity: position.liquidity,
      lower: position.lower, upper: position.upper,
      reconciliation: normalized.value.reconciliation, nativeDebited: nativeBefore - nativeAfter },
  };
  const path = file.replace(/(\.json)?$/, ".buyback.json");
  await Bun.write(path, JSON.stringify(report, (_, value) => typeof value === "bigint" ? String(value) : value, 2) + "\n");
  console.log("Verified rejected offer, repriced treasury buyback and vault settlement:", path);
} finally {
  ctx.store.close();
}
