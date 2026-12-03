import {
  type Address,
  decodeFunctionData,
  domainSeparator,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  type Hash,
  hashTypedData,
  type PublicClient,
  toEventSelector,
  type Transaction,
  type TransactionReceipt,
} from "viem";
import {
  decodeSettlementReceipt,
  type ExternalAward,
  externalAwardTypedData,
  type ExternalQuote,
  externalQuoteAmounts,
  externalQuoteDigest,
  externalQuoteTypedData,
  type ExternalRfq,
  externalRfqTypedData,
  externalSettlementCall,
  hashFlowIntent,
  hashIntent,
  type Intent,
  intentTypedData,
  pairClearinghouseAbi,
  parseExternalAward,
  parseExternalQuote,
  parseExternalRfq,
  settlementTransfersMatch,
  singleSettlementBatchId,
  simulateSettlement,
  toRuntimeIntent,
  type VerifiedDeployment,
  verifyCuratorSignature,
  verifyExternalAward,
  verifyExternalQuote,
  verifyExternalRfq,
} from "@vennor/sdk";
import { currentDeployment, sendWithMargin, type WorkspaceSession } from "./client";
import { reviewInstruction, solverText } from "./curator";
import { confirmedLP } from "./lp";

type Session = WorkspaceSession;
type Deployment = VerifiedDeployment;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
async function orderState(s: Session, intent: Intent) {
  const review = await reviewInstruction(s.client, s.deployment, intent, true);
  const { block, state, flowSold, preview } = review;
  const d = { ...s.deployment, blockNumber: BigInt(block.number), verifiedBlockHash: block.hash };
  const total = BigInt(intent.sellAmount);
  const remainingSell = total - (flowSold ?? 0n);
  // Public swaps sold all of a resting order, dust or not: nothing is left for a solver.
  if (flowSold !== null && remainingSell === 0n) throw Error(solverText.filled);
  if (remainingSell <= 0n || remainingSell > total) throw Error("There is no open quantity to quote.");
  return {
    d,
    remainingSell,
    minimumBuy: ceil(BigInt(intent.minBuyAmount) * remainingSell, total),
    now: BigInt(block.timestamp),
    curator: preview.curator,
    reference: state.reference[0],
    sellToken: d.currencies[intent.sellToken0 ? 0 : 1],
    buyToken: d.currencies[intent.sellToken0 ? 1 : 0],
  };
}
const mustOwn = (required: Address, actual: Address) => {
  if (!same(required, actual)) throw Error("Connect the account authorized for this step.");
};
export async function signExternalRfq(s: Session, intent: Intent): Promise<ExternalRfq> {
  const { d, curator } = await orderState(s, intent);
  mustOwn(curator, s.account);
  const draft = {
    schema: "vennor-rfq/1" as const,
    chainId: d.chainId,
    clearinghouse: d.clearinghouse,
    deploymentBlockHash: d.blockHash,
    intent,
    intentDigest: hashIntent(intent, d.domain),
  };
  const signature = await s.wallet.signTypedData({ ...externalRfqTypedData(draft, d), account: s.account });
  const r = parseExternalRfq({ ...draft, signature }, d);
  await verifyExternalRfq(s.client, await currentDeployment(s.client, d), r);
  return r;
}
export async function inspectExternalRfq(s: Session, rfq: ExternalRfq) {
  const r = parseExternalRfq(rfq, s.deployment);
  const state = await orderState(s, r.intent);
  await verifyExternalRfq(s.client, state.d, r);
  return state;
}
// Gas belongs to the solver. Only the asset transfer enters the quoted price and the vault's fill cost.
function checkCurrentTerms(r: ExternalRfq, q: ExternalQuote, state: Awaited<ReturnType<typeof orderState>>) {
  const { required } = externalQuoteAmounts(
    BigInt(r.intent.sellAmount),
    BigInt(q.remainingSell),
    BigInt(q.offeredBuy),
    state.remainingSell,
  );
  const wad = 10n ** 18n;
  const loss = r.intent.sellToken0
    ? ceil(state.remainingSell * state.reference, wad) - required
    : state.remainingSell - required * state.reference / wad;
  if (required < state.minimumBuy || loss > BigInt(r.intent.maxActionCostQuote)) {
    throw Error("Quote misses the signed output or cost limit.");
  }
  return required;
}
export async function signExternalQuote(
  s: Session,
  rfq: ExternalRfq,
  offeredBuy: bigint,
  expiresAt: bigint,
  expectedRemainingSell: bigint,
): Promise<ExternalQuote> {
  const state = await inspectExternalRfq(s, rfq);
  const { d, remainingSell, now } = state;
  if (remainingSell !== expectedRemainingSell) {
    throw Error("Public fills changed the remainder. Refresh the quote.");
  }
  if (expiresAt <= now) throw Error("The quote has expired.");
  const draft = parseExternalQuote(
    {
      schema: "vennor-quote/1",
      deploymentBlockHash: d.blockHash,
      intentDigest: rfq.intentDigest,
      solver: s.account,
      remainingSell: String(remainingSell),
      offeredBuy: String(offeredBuy),
      expiresAt: String(expiresAt),
      signature: "0x",
    },
    rfq,
    d,
  );
  checkCurrentTerms(rfq, draft, state);
  const signature = await s.wallet.signTypedData({ ...externalQuoteTypedData(draft, d), account: s.account });
  const q = { ...draft, signature };
  await verifyExternalQuote(s.client, await currentDeployment(s.client, d), rfq, q);
  return q;
}
export async function signExternalAward(
  s: Session,
  r: ExternalRfq,
  q: ExternalQuote,
): Promise<ExternalAward> {
  const state = await orderState(s, r.intent);
  const { d } = state;
  mustOwn(state.curator, s.account);
  await verifyExternalQuote(s.client, d, r, q);
  if (state.remainingSell !== BigInt(q.remainingSell)) {
    throw Error("The quoted quantity changed. Ask for a fresh bid.");
  }
  checkCurrentTerms(r, q, state);
  const awardSignature = await s.wallet.signTypedData({
    ...externalAwardTypedData(r, q, d),
    account: s.account,
  });
  const latest = await orderState(s, r.intent);
  await verifyExternalQuote(s.client, latest.d, r, q);
  if (latest.remainingSell !== state.remainingSell) {
    throw Error("Public fills changed the quote during signing.");
  }
  checkCurrentTerms(r, q, latest);
  const signature = await s.wallet.signTypedData({
    ...intentTypedData(r.intent, d.domain),
    account: s.account,
  });
  const a = parseExternalAward(
    {
      schema: "vennor-award/1",
      intentDigest: r.intentDigest,
      quoteDigest: externalQuoteDigest(q, d),
      signature,
      awardSignature,
    },
    r,
    q,
    d,
  );
  await verifyExternalAward(s.client, await currentDeployment(s.client, d), r, q, a);
  return a;
}
export async function externalFunding(s: Session, r: ExternalRfq, q: ExternalQuote, a: ExternalAward) {
  mustOwn(q.solver, s.account);
  const state = await orderState(s, r.intent);
  const { d, buyToken, remainingSell } = state;
  await verifyExternalAward(s.client, d, r, q, a);
  const required = checkCurrentTerms(r, q, state);
  const token = {
    address: buyToken,
    abi: erc20Abi,
    blockHash: d.verifiedBlockHash,
    requireCanonical: true,
  } as const;
  const [balance, allowance] = await Promise.all([
    s.client.readContract({ ...token, functionName: "balanceOf", args: [s.account] }),
    s.client.readContract({ ...token, functionName: "allowance", args: [s.account, d.clearinghouse] }),
  ]);
  return { d, required, balance, allowance, buyToken, remainingSell };
}
export async function approveExternal(s: Session, r: ExternalRfq, q: ExternalQuote, a: ExternalAward) {
  const f = await externalFunding(s, r, q, a);
  if (f.allowance >= f.required || f.balance < f.required) {
    throw Error("Verify the solver balance and exact allowance.");
  }
  const tx = {
    address: f.buyToken,
    abi: erc20Abi,
    functionName: "approve",
    args: [f.d.clearinghouse, f.required],
  } as const;
  const simulated = await s.client.simulateContract({ ...tx, account: s.account });
  if (!simulated.result) throw Error("Token approval simulation failed.");
  return sendWithMargin(s.client, s.wallet, {
    account: s.account,
    chain: s.wallet.chain ?? null,
    to: f.buyToken,
    data: encodeFunctionData(tx),
  });
}
export async function executeExternal(s: Session, r: ExternalRfq, q: ExternalQuote, a: ExternalAward) {
  const f = await externalFunding(s, r, q, a);
  if (f.allowance < f.required || f.balance < f.required) {
    throw Error("Fund and approve the exact solver payment first.");
  }
  const call = externalSettlementCall(r, q, a, f.d);
  const result = await simulateSettlement(s.client, f.d, call, s.account);
  if (!result.ok) throw Error(result.errors[0]?.detail ?? "Single settlement simulation failed.");
  const head = await s.client.getBlock({ blockTag: "latest" });
  if (head.timestamp >= BigInt(q.expiresAt)) throw Error("The quote expired before submission.");
  return sendWithMargin(s.client, s.wallet, {
    account: s.account,
    chain: s.wallet.chain ?? null,
    to: result.value.to,
    data: result.value.data,
  });
}
export async function externalReceipt(
  c: PublicClient,
  d: Deployment,
  request: ExternalRfq,
  quote: ExternalQuote,
  hash: Hash,
) {
  await currentDeployment(c, d);
  const r = parseExternalRfq(request, d), q = parseExternalQuote(quote, r, d);
  const receipt = await confirmedLP(c, hash);
  const tx = await c.getTransaction({ hash: receipt.transactionHash });
  if ((await c.getChainId()) !== d.chainId) throw Error("Settlement receipt belongs to another chain.");
  const atInclusion = { ...d, blockNumber: receipt.blockNumber, verifiedBlockHash: receipt.blockHash };
  const block = await verifyExternalRfq(c, atInclusion, r);
  if (
    !await verifyCuratorSignature(
      c,
      d.clearinghouse,
      q.solver,
      hashTypedData(externalQuoteTypedData(q, d)),
      q.signature,
      block,
    )
  ) {
    throw Error("The receipt's quote was not signed by this solver.");
  }
  return {
    ...reconcileExternalSettlement(d, r, q, tx, receipt),
    quoteExpiredAtInclusion: BigInt(block.timestamp) >= BigInt(q.expiresAt),
  };
}

const vaultSettledTopic = toEventSelector(getAbiItem({ abi: pairClearinghouseAbi, name: "VaultSettled" }));
const singleSettled = getAbiItem({ abi: pairClearinghouseAbi, name: "SingleSettled" });

/**
 * The transaction that settled this exact quote: the clearinghouse's SingleSettled event for the batch id the intent,
 * plan and solver commit to, searched from fromBlock (at most the last 1,000 blocks). Null while there is none.
 */
export async function findExternalSettlement(
  c: Pick<PublicClient, "getBlockNumber" | "getLogs">,
  d: Pick<Deployment, "clearinghouse" | "domain">,
  r: Pick<ExternalRfq, "intent">,
  q: Pick<ExternalQuote, "offeredBuy" | "remainingSell" | "solver">,
  fromBlock: bigint,
) {
  const { planBuy } = externalQuoteAmounts(BigInt(r.intent.sellAmount), BigInt(q.remainingSell), BigInt(q.offeredBuy));
  const batchId = singleSettlementBatchId(
    domainSeparator({ domain: d.domain }), toRuntimeIntent(r.intent), { residualBuy: planBuy, feeQuote: 0n }, q.solver,
  );
  const head = await c.getBlockNumber();
  const from = head > fromBlock + 999n ? head - 999n : fromBlock;
  const logs = await c.getLogs({ address: d.clearinghouse, event: singleSettled, args: { batchId }, fromBlock: from, toBlock: head });
  return logs.at(-1)?.transactionHash ?? null;
}

/** Reconcile one mined Vennor settlement against already authenticated RFQ and quote terms. */
export function reconcileExternalSettlement(
  d: Deployment,
  r: Pick<ExternalRfq, "intent">,
  q: Pick<ExternalQuote, "offeredBuy" | "remainingSell" | "solver">,
  tx: Pick<Transaction, "to" | "from" | "input" | "hash" | "blockHash" | "transactionIndex">,
  receipt: Pick<TransactionReceipt, "status" | "logs" | "transactionHash" | "blockHash" | "blockNumber" | "transactionIndex">,
) {
  if (!tx.to || tx.hash !== receipt.transactionHash || tx.blockHash !== receipt.blockHash ||
      tx.transactionIndex !== receipt.transactionIndex ||
      receipt.logs.some((log, index, logs) => log.removed || log.blockHash !== receipt.blockHash ||
        log.blockNumber !== receipt.blockNumber || log.transactionHash !== receipt.transactionHash ||
        log.transactionIndex !== receipt.transactionIndex || log.logIndex === null ||
        (index > 0 && log.logIndex <= logs[index - 1].logIndex!))) {
    throw Error("Transaction or logs do not match the mined receipt.");
  }
  const { planBuy } = externalQuoteAmounts(
    BigInt(r.intent.sellAmount),
    BigInt(q.remainingSell),
    BigInt(q.offeredBuy),
  );
  const intent = toRuntimeIntent(r.intent), plan = { residualBuy: planBuy, feeQuote: 0n };
  const batchId = singleSettlementBatchId(domainSeparator({ domain: d.domain }), intent, plan, q.solver);
  if (same(tx.to, d.clearinghouse)) {
    const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
    if (call.functionName !== "executeSingle" || !same(tx.from, q.solver) ||
        !same(tx.input, encodeFunctionData({
          abi: pairClearinghouseAbi, functionName: "executeSingle", args: [intent, call.args[1], plan],
        }))) throw Error("Direct clearinghouse calldata or sender differs from the signed quote.");
  }
  // For a forwarder the outer sender and calldata belong to the wallet or bundler. The verified
  // clearinghouse emits this batch ID only after executing that exact intent, plan and solver.
  const result = decodeSettlementReceipt(d, { ...receipt, chainId: d.chainId });
  const settledAt = receipt.logs.find(log => same(log.address, d.clearinghouse) &&
    log.topics[0] === vaultSettledTopic)?.logIndex;
  if (
    !result.ok || result.value.mode !== "single" || !same(result.value.batchId, batchId) ||
    result.value.legs.length !== 1 || settledAt == null ||
    !same(result.value.solver, q.solver) ||
    !settlementTransfersMatch(d, receipt.logs, result.value, [r.intent.sellToken0], settledAt)
  ) {
    throw Error("Settlement commitment, solver or transfers differ from the signed quote.");
  }
  const leg = result.value.legs[0], flowSell = leg.flowSell ?? 0n, flowBuy = leg.flowBuy ?? 0n;
  const { required } = externalQuoteAmounts(
    BigInt(r.intent.sellAmount),
    BigInt(q.remainingSell),
    BigInt(q.offeredBuy),
    leg.residualSell,
  );
  if (
    !same(leg.vault, r.intent.vault) || leg.nonce !== BigInt(r.intent.nonce) ||
    leg.residualBuy !== required ||
    leg.explicitFeeQuote !== 0n || leg.residualSell + flowSell !== BigInt(r.intent.sellAmount) ||
    (leg.flowId && !same(leg.flowId, hashFlowIntent(r.intent, d.domain)))
  ) throw Error("Observed amounts differ from the execution terms.");
  return {
    hash: receipt.transactionHash,
    blockNumber: String(receipt.blockNumber),
    remainingSell: String(leg.residualSell),
    paidBuy: String(leg.residualBuy),
    flowSell: String(flowSell),
    flowBuy: String(flowBuy),
  };
}
