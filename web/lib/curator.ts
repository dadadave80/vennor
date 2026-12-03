import { currentDeployment, sendWithMargin } from "./client";
import { inviteId } from "./solver-handoff";
import {
  type Address,
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  type Hash,
  type Hex,
  http,
  isAddress,
  isHash,
  parseAbi,
  type PublicClient,
  toHex,
  type WalletClient,
  zeroAddress,
} from "viem";
import {
  hashFlowIntent,
  hashIntent,
  humanPriceToAtomicWad,
  type Intent,
  pairClearinghouseAbi,
  previewFlow,
  previewIntent,
  type FlowState,
  readFlowState,
  referenceOracleAbi,
  settlementAmounts,
  type SettlementCall,
  simulateSettlement,
  strategyVaultAbi,
  validateIntentWire,
  type VerifiedDeployment,
  verifyCuratorSignature,
} from "@vennor/sdk";

type Deployment = VerifiedDeployment;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const WAD = 10n ** 18n;
const min = (a: bigint, b: bigint) => a < b ? a : b;
/** Decimal whole-token price -> the exact atomic WAD signed by the curator. */
export function parseReferencePrice(text: string, decimals0: number, decimals1: number) {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw Error("Enter a positive decimal price.");
  const [whole, fractional = ""] = text.split(".");
  const fraction = fractional.replace(/0+$/, "");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) throw Error("The price must be greater than zero.");
  const scale = 18 + decimals1 - decimals0;
  if (fraction.length > Math.max(0, scale)) throw Error("This token pair cannot represent that price exactly.");
  // A uint256 has at most 78 decimal digits before undoing the token decimal shift.
  if (digits.length > 78 + Math.max(0, -scale)) throw Error("Price exceeds the contract’s uint256 range.");
  try {
    return humanPriceToAtomicWad(
      { numerator: digits, denominator: String(10n ** BigInt(fraction.length)) },
      decimals0,
      decimals1,
    );
  } catch (err) {
    if (err instanceof RangeError && err.message.includes("fractional")) {
      throw Error("This token pair cannot represent that price exactly.");
    }
    throw err;
  }
}
export function formatReferencePrice(wad: bigint, decimals0: number, decimals1: number) {
  return formatUnits(wad * 10n ** BigInt(decimals0), 18 + decimals1);
}

export type Preference = "independent" | "match";
export type Instruction = {
  intent: Intent;
  signature: Hex;
  digest: Hash;
  solver: Address;
  preference: Preference;
  matchUntilMs?: number;
};
export type DeskProps = {
  client: PublicClient;
  wallet: WalletClient;
  account: Address;
  deployment: Deployment;
  vault: Address;
  onTransaction: (hash: Hash, label?: string) => void;
  /** The demo token faucet, when the deployment has one. */
  faucet?: Address;
};
function identity(d: Deployment, vault: Address) {
  const v = d.vaults.find((v) => same(v.vault, vault));
  if (!v) throw Error("Unknown vault for this deployment.");
  return v;
}
export async function managementState(c: PublicClient, d: Deployment, vault: Address) {
  const v = identity(d, vault);
  const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
  const read = { ...pin, address: vault, abi: strategyVaultAbi } as const;
  const [head, phase, paused, epoch, budget, position, assets, last, reference] = await Promise.all([
    c.getBlock({ blockHash: d.verifiedBlockHash }),
    c.readContract({ ...read, functionName: "phase" }),
    c.readContract({ ...read, functionName: "managementPaused" }),
    c.readContract({ ...read, functionName: "positionEpoch" }),
    c.readContract({ ...read, functionName: "remainingBudgetQuote" }),
    c.readContract({ ...read, functionName: "position" }),
    c.readContract({ ...read, functionName: "totalAssets" }),
    c.readContract({ ...read, functionName: "lastRebalanceAt" }),
    c.readContract({ ...pin, address: d.oracle, abi: referenceOracleAbi, functionName: "read" }),
  ]);
  return { v, phase, paused, epoch, budget, position, assets, last, reference, time: head.timestamp };
}
export type ManagementState = Awaited<ReturnType<typeof managementState>>;
export function managementIssue(s: ManagementState) {
  if (s.phase !== 1) return s.phase === 2 ? "The vault is closed." : "Management opens after activation.";
  if (s.paused) return "The curator paused management.";
  if (s.time > BigInt(s.v.policy.expiry)) return "The mandate expired.";
  if (
    s.reference[2] > s.time || s.time - s.reference[2] > BigInt(s.v.policy.oracleMaxAge) ||
    s.reference[0] === 0n
  ) return "The reference price is stale or unavailable.";
  const ready = rebalanceReadyAt(s);
  if (ready !== null) {
    const at = new Date(Number(ready) * 1000).toISOString().slice(11, 19);
    return `The vault waits ${s.v.policy.minRebalanceInterval} s between rebalances. Available in ${ready - s.time} s, at ${at} UTC; this panel refreshes then.`;
  }
  return null;
}
/** Chain time when the minimum rebalance interval next allows an action, or null when it already does. */
export function rebalanceReadyAt(s: ManagementState) {
  const ready = s.last + BigInt(s.v.policy.minRebalanceInterval);
  return s.time < ready ? ready : null;
}
export function draftIntent(d: Deployment, s: ManagementState, nonce: bigint): Intent {
  const sellToken0 = same(s.v.vault, d.vaults[0].vault);
  const amount = s.assets[sellToken0 ? 0 : 1] / 100n;
  const gross = amount * (sellToken0 ? s.reference[0] : WAD) / (sellToken0 ? WAD : s.reference[0] || 1n);
  return {
    vault: s.v.vault,
    poolId: d.poolId,
    policyHash: s.v.policyHash,
    positionEpoch: String(s.epoch),
    nonce: String(nonce),
    validAfter: String(s.time),
    deadline: String(min(s.time + 600n, BigInt(s.v.policy.expiry))),
    lower: s.position.liquidity ? s.position.lower : s.v.policy.initialLower,
    upper: s.position.liquidity ? s.position.upper : s.v.policy.initialUpper,
    sellToken0,
    sellAmount: String(amount),
    minBuyAmount: String(gross * 9980n / 10000n),
    minLiquidity: "1",
    maxActionCostQuote: String(
      min(
        s.budget,
        (s.assets[0] * s.reference[0] / WAD + s.assets[1]) * BigInt(s.v.policy.maxActionCostBps) / 10000n,
      ),
    ),
    maxExplicitFeeQuote: "0",
    minPriceWad: String(s.reference[0]),
    maxPriceWad: String(s.reference[0]),
  };
}
function vaultLimit(d: Deployment, vault: Address, detail: string) {
  const name = same(d.vaults[0].vault, vault) ? "Vault A" : "Vault B";
  return new VaultLimitError("This update exceeds " + name + "’s limit. Neither vault was changed. " + detail);
}
/** A signed term no longer fits the vault's mandate. */
export class VaultLimitError extends Error {
  override name = "VaultLimitError";
}
/** The curator-facing refusals of checkInstruction and flowGate; solverFlowError rewords them for the solver desk. */
export const curatorText = {
  foreign: "Instruction belongs to a different vault, pool or policy.",
  epoch: "This request is out of date because the vault changed after it was signed. The curator must sign a new one.",
  window: "This instruction needs to be refreshed. Its execution window is outside current mandate time.",
  band: "Reference price is outside the signed band.",
  inventory: "This instruction needs to be refreshed. Its sell quantity exceeds current vault inventory.",
  budget: "This instruction needs to be refreshed. The remaining cost budget is below the signed cap.",
  pausedFlow: "Management is paused, so the order's filled amount can't be read. Resume management or close the order, then review again.",
  used: "This nonce was filled or cancelled. Review a new instruction.",
} as const;
export const solverText = {
  expired: "This request has expired.",
  awardExpired: "This request expired before you settled. The award can no longer be used.",
  filled: "Nothing is left of this request to fill.",
} as const;
const solverWording: Record<string, string> = {
  [curatorText.foreign]: "This request was signed for a different vault, pool or policy, so it can't be settled here.",
  [curatorText.epoch]: "This request is out of date: the vault's position changed after it was signed. Quote a newer request.",
  [curatorText.band]: "The pool's reference price is outside this request's signed band, so it can't be settled right now.",
  [curatorText.inventory]: "The vault no longer holds the amount this request sells, so it can't be settled.",
  [curatorText.budget]: "The vault's management cost budget is used up, so no solver can settle this request.",
  [curatorText.pausedFlow]: "The curator paused this vault's management, so this request can't be quoted or settled right now.",
  [curatorText.used]: solverText.filled,
  "The curator paused management.": "The curator paused this vault's management, so this request can't be quoted or settled right now.",
  "The vault is closed.": "The vault has closed, so this request can't be settled.",
  "Management opens after activation.": "The vault is not active yet, so this request can't be settled.",
  "The mandate expired.": "The vault's mandate has expired, so this request can't be settled.",
  "The reference price is stale or unavailable.": "The vault's reference price is stale, so this request can't be settled right now. Try again shortly.",
  "Connect the account authorized for this step.": "Connect the solver wallet that signed this quote.",
};
/**
 * The same refusal in a solver's words: the desk's solver seat never sees instructions meant for the curator.
 * A closed execution window reads as expired unless early (the request starts later); won marks an award the solver holds.
 */
export function solverFlowError(error: unknown, { won = false, early = false }: { won?: boolean; early?: boolean } = {}) {
  if (!(error instanceof Error)) return error;
  if (error.message === curatorText.window) {
    return Error(early ? "This request is not live yet. Try again shortly." : won ? solverText.awardExpired : solverText.expired);
  }
  if (won && error.message === solverText.expired) return Error(solverText.awardExpired);
  if (error instanceof VaultLimitError) return Error("This request no longer fits the vault's mandate, so it can't be settled.");
  if (error instanceof ForeignFlowError) return Error("Another order rests on this vault, so this request can't be settled until it closes.");
  if (error.message.startsWith("The vault waits ")) return Error("The vault is between rebalances. Try again in a minute.");
  const text = solverWording[error.message];
  return text ? Error(text) : error;
}
export function checkInstruction(i: Intent, s: ManagementState, d: Deployment, flowSold = 0n) {
  const issue = managementIssue(s);
  if (issue) throw Error(issue);
  if (!same(i.vault, s.v.vault) || !same(i.poolId, d.poolId) || !same(i.policyHash, s.v.policyHash)) {
    throw Error(curatorText.foreign);
  }
  if (BigInt(i.positionEpoch) !== s.epoch) {
    throw Error(curatorText.epoch);
  }
  if (
    BigInt(i.deadline) < s.time || BigInt(i.deadline) > BigInt(s.v.policy.expiry) ||
    BigInt(i.validAfter) > s.time
  ) {
    throw Error(curatorText.window);
  }
  if (BigInt(i.minPriceWad) > s.reference[0] || BigInt(i.maxPriceWad) < s.reference[0]) {
    throw Error(curatorText.band);
  }
  const width = i.upper - i.lower, p = s.v.policy;
  if (
    i.lower < -887272 || i.upper > 887272 || i.lower % d.tickSpacing || i.upper % d.tickSpacing ||
    width < p.minWidth || width > p.maxWidth ||
    Math.abs(i.lower + i.upper - 2 * s.reference[1]) > 2 * p.maxCenterDeviation
  ) throw vaultLimit(d, i.vault, "Proposed range exceeds the mandate.");
  if (BigInt(i.sellAmount) - flowSold > s.assets[i.sellToken0 ? 0 : 1]) {
    throw Error(curatorText.inventory);
  }
  if (BigInt(i.maxActionCostQuote) > s.budget) {
    throw Error(curatorText.budget);
  }
  if (BigInt(i.maxExplicitFeeQuote) > BigInt(i.maxActionCostQuote)) {
    throw vaultLimit(d, i.vault, "Maximum explicit fee exceeds the action cost limit.");
  }
}
type FlowView = { status: "unopened" | "open" | "foreign" | "spent"; sold: bigint | null };
/** An order other than this intent's rests on the vault. The curator's own earlier order is recovered from its posting transaction. */
export class ForeignFlowError extends Error {
  override name = "ForeignFlowError";
}
/** For the vault's curator, whose order from another session is the likely blocker: where to load its terms. */
export function curatorFlowError(error: unknown) {
  return error instanceof ForeignFlowError
    ? new ForeignFlowError(error.message + " If it is your order from another session, load its terms under “Recover original terms for settlement” by pasting its posting transaction hash.")
    : error;
}
/**
 * What an open flow means for settling this intent: the amount public swaps already filled when the
 * flow is this intent's own, null when the intent opened none. A foreign flow blocks settlement,
 * which would revert FlowActive on chain.
 */
export function flowGate(flow: FlowView | null, used: boolean): bigint | null {
  if (flow?.status === "foreign") {
    throw new ForeignFlowError(
      "Another order rests on this vault, so settlement is not offered until it closes.",
    );
  }
  if (flow?.status === "open") {
    // readFlowState leaves sold null only while a pause holds the order's escrow.
    if (flow.sold === null) throw Error(curatorText.pausedFlow);
    return flow.sold;
  }
  if (used) throw Error(curatorText.used);
  return null;
}
export async function reviewInstruction(c: PublicClient, d: Deployment, i: Intent, settling = false) {
  const current = await currentDeployment(c, d);
  const [preview, state, used] = await Promise.all([
    previewIntent(c, current, i),
    managementState(c, current, i.vault),
    c.readContract({
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "nonceUsed",
      args: [i.vault, BigInt(i.nonce)],
      blockHash: current.verifiedBlockHash,
      requireCanonical: true,
    }),
  ]);
  // A flow spends its nonce at open, so a used nonce may still be this intent's resting flow.
  const flow = used || settling ? (await previewFlow(c, current, i)).flow : null;
  const flowSold = flowGate(flow, used);
  checkInstruction(i, state, d, flowSold ?? 0n);
  return {
    preview,
    state,
    flowSold,
    block: {
      chainId: String(d.chainId),
      number: String(current.blockNumber),
      hash: current.verifiedBlockHash,
      timestamp: String(state.time),
    },
  };
}
async function walletGuard(wallet: WalletClient, account: Address, d: Deployment) {
  if (
    await wallet.getChainId() !== d.chainId || !(await wallet.getAddresses()).some((a) => same(a, account))
  ) throw Error("Wallet account or chain changed. Reconnect.");
}
export async function signInstruction(
  c: PublicClient,
  w: WalletClient,
  account: Address,
  d: Deployment,
  i: Intent,
  solver: Address,
  preference: Preference,
): Promise<Instruction> {
  if (!same(account, identity(d, i.vault).curator)) throw Error("Connect the immutable curator to sign.");
  if (!isAddress(solver) || same(solver, zeroAddress)) throw Error("Enter the intended solver address.");
  const { preview, block } = await reviewInstruction(c, d, i);
  await walletGuard(w, account, d);
  const signature = await w.signTypedData({ ...preview.typedData, account });
  if (!await verifyCuratorSignature(c, d.clearinghouse, account, preview.digest, signature, block)) {
    throw Error("Wallet signature did not verify for the curator.");
  }
  return {
    intent: structuredClone(i),
    signature,
    digest: preview.digest,
    solver: getAddress(solver),
    preference,
  };
}
export async function reviewOrder(c: PublicClient, d: Deployment, i: Intent) {
  const current = await currentDeployment(c, d);
  const [state, preview, floor] = await Promise.all([
    managementState(c, current, i.vault),
    previewFlow(c, current, i),
    flowValidAfterFloor(c, current, current.verifiedBlockHash),
  ]);
  checkInstruction(i, state, d);
  if (!preview.state.mark.tradingOpen || (floor !== null && BigInt(i.validAfter) < floor)) {
    throw Error("Open trading first, then refresh an instruction issued after the opening second.");
  }
  if (BigInt(i.sellAmount) === 0n || BigInt(i.minBuyAmount) === 0n) {
    throw Error("A resting order needs a positive sale and minimum output.");
  }
  if (preview.flow.status !== "unopened") {
    throw Error("This vault or nonce already has an order. Refresh the vault.");
  }
  return { current, state, preview };
}

export async function postOrder(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  account: Address,
  i: Intent,
  reviewed: Hash,
  active = () => true,
) {
  if (!same(account, identity(d, i.vault).curator)) throw Error("Connect the vault curator.");
  const { current, state, preview } = await reviewOrder(c, d, i);
  if (reviewed !== preview.digest) throw Error("The reviewed order changed.");
  await walletGuard(w, account, d);
  if (!active()) throw Error("The active curator view changed.");
  const signature = await w.signTypedData({ ...preview.typedData, account });
  const block = {
    chainId: String(d.chainId),
    number: String(current.blockNumber),
    hash: current.verifiedBlockHash,
    timestamp: String(state.time),
  };
  if (!await verifyCuratorSignature(c, d.clearinghouse, account, reviewed, signature, block)) {
    throw Error("The order signature could not be verified.");
  }
  const latest = await currentDeployment(c, d);
  const sim = await simulateSettlement(
    c,
    latest,
    { mode: "flow-open", leg: { intent: i, signature } },
    account,
  );
  if (!sim.ok) {
    throw Error(sim.errors[0]?.detail ?? "The order could not be posted under the current limits.");
  }
  if (!active()) throw Error("The active curator view changed. Post the order from the curator view.");
  await walletGuard(w, account, d);
  return sendWithMargin(c, w, { account, chain: w.chain ?? null, to: sim.value.to, data: sim.value.data });
}

export async function closeOrder(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  vault: Address,
  account: Address,
) {
  identity(d, vault);
  const latest = await currentDeployment(c, d);
  const tx = { account, address: vault, abi: strategyVaultAbi, functionName: "closeFlow" } as const;
  await c.simulateContract({ ...tx, blockNumber: latest.blockNumber });
  await walletGuard(w, account, d);
  return sendWithMargin(c, w, { account, chain: w.chain ?? null, to: vault, data: encodeFunctionData(tx) });
}

// Only the unsigned, public terms of an open flow are recoverable. A resume requires a new signature.
export async function recoverOrder(c: PublicClient, d: Deployment, vault: Address, hash: Hash) {
  const latest = await currentDeployment(c, d);
  const [receipt, tx, state] = await Promise.all([
    c.getTransactionReceipt({ hash }),
    c.getTransaction({ hash }),
    readFlowState(c, latest, vault, { blockHash: latest.verifiedBlockHash }),
  ]);
  if (
    !tx.to || !same(tx.to, d.clearinghouse) || receipt.status !== "success" ||
    tx.blockHash !== receipt.blockHash ||
    receipt.blockNumber > latest.blockNumber ||
    (await c.getBlock({ blockNumber: receipt.blockNumber })).hash !== receipt.blockHash
  ) {
    throw Error("Enter the confirmed transaction that posted this order to the clearinghouse.");
  }
  const call = decodeFunctionData({ abi: pairClearinghouseAbi, data: tx.input });
  if (call.functionName !== "openFlow") throw Error("The transaction did not post a flow order.");
  const fields = Object.fromEntries(
    Object.entries(call.args[0]).map((
      [key, value],
    ) => [key, typeof value === "bigint" ? String(value) : value]),
  );
  const i = validateIntentWire(fields);
  if (
    !i.ok || !state.flow.open || !same(i.value.vault, vault) ||
    hashFlowIntent(i.value, d.domain) !== state.flow.id
  ) throw Error("The transaction belongs to a different or closed order.");
  return i.value;
}

/** Volatile private RFQ inbox, shared only within this open application tab. */
export class SessionDesk {
  private rows = new Map<string, Instruction>();
  submit(d: Deployment, row: Instruction, nowMs = Date.now()) {
    if (
      hashIntent(row.intent, d.domain) !== row.digest ||
      !same(identity(d, row.intent.vault).policyHash, row.intent.policyHash) ||
      !same(row.intent.poolId, d.poolId)
    ) throw Error("Signed request does not match this deployment.");
    this.rows.set(row.digest, {
      ...structuredClone(row),
      matchUntilMs: this.rows.get(row.digest)?.matchUntilMs ?? nowMs + 10_000,
    });
  }
  inbox(d: Deployment, account: Address) {
    return Array.from(this.rows.values()).filter((row) =>
      same(row.solver, account) && same(d.poolId, row.intent.poolId) &&
      hashIntent(row.intent, d.domain) === row.digest
    ).map((row) => structuredClone(row));
  }
  remove(digest: Hash) {
    this.rows.delete(digest);
  }
}
export const desk = new SessionDesk();
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** `resumed` maps the digest of an intent whose flow is open to what public swaps already filled. */
export function quoteSettlement(
  d: Deployment,
  rows: Instruction[],
  solver: Address,
  price: bigint,
  resumed: ReadonlyMap<string, bigint> = new Map(),
) {
  if (rows.length < 1 || rows.length > 2 || price <= 0n) {
    throw Error("Choose one instruction or two compatible vaults.");
  }
  if (rows.length === 2 && rows.some((r) => resumed.has(r.digest))) {
    throw Error("A resting flow settles singly. Select its instruction alone.");
  }
  if (rows.some((r) => !same(r.solver, solver) || hashIntent(r.intent, d.domain) !== r.digest)) {
    throw Error("This request belongs to another solver or deployment.");
  }
  const ordered = [...rows].sort((a, b) =>
    Number(same(b.intent.vault, d.vaults[0].vault)) - Number(same(a.intent.vault, d.vaults[0].vault))
  );
  let matched0 = 0n, matched1 = 0n;
  if (ordered.length === 2) {
    const [a, b] = ordered;
    if (
      same(a.intent.vault, b.intent.vault) || a.intent.sellToken0 === b.intent.sellToken0 ||
      ordered.some((r) => r.preference !== "match")
    ) throw Error("These requests do not permit an opposite-direction match.");
    const [zero, one] = a.intent.sellToken0 ? [a.intent, b.intent] : [b.intent, a.intent];
    const floor = BigInt(zero.minPriceWad) > BigInt(one.minPriceWad)
      ? BigInt(zero.minPriceWad)
      : BigInt(one.minPriceWad);
    if (floor !== price || min(BigInt(zero.maxPriceWad), BigInt(one.maxPriceWad)) !== price) {
      throw Error("Fixed residuals require the signed price bands to intersect at the reference alone.");
    }
    matched0 = min(BigInt(zero.sellAmount), BigInt(one.sellAmount) * WAD / price);
    matched1 = (matched0 * price + WAD - 1n) / WAD;
    if (!matched0 || !matched1) throw Error("These instructions have no executable cross.");
  }
  const needed: [bigint, bigint] = [0n, 0n];
  const legs = ordered.map((row) => {
    const i = row.intent,
      requested = BigInt(i.sellAmount),
      flowSold = resumed.get(row.digest) ?? 0n,
      sold = requested - flowSold,
      matchedSell = i.sellToken0 ? matched0 : matched1,
      matchedBuy = i.sellToken0 ? matched1 : matched0;
    const residualSell = sold - matchedSell;
    // Both modes use the same manually offered solver spread. Gas is borne by the solver.
    const buy = (sell: bigint) =>
      sell * (i.sellToken0 ? price : WAD) * 9985n / ((i.sellToken0 ? WAD : price) * 10000n);
    // The plan quotes the whole unmatched leg; the clearinghouse scales the payment to what flow left.
    // Fills landing before inclusion shrink this residual further, and that is the solver's risk.
    const planResidualBuy = buy(requested - matchedSell);
    const residualBuy = flowSold
      ? ceilDiv(planResidualBuy * residualSell, requested - matchedSell)
      : planResidualBuy;
    const gross = matchedBuy + residualBuy;
    if (
      price < BigInt(i.minPriceWad) || price > BigInt(i.maxPriceWad) ||
      gross < ceilDiv(BigInt(i.minBuyAmount) * sold, requested) ||
      (residualSell > 0n && residualBuy === 0n)
    ) throw vaultLimit(d, i.vault, "Quoted fill misses a signed price or output limit.");
    // The clearinghouse charges adverse rounding on matched and residual flows independently.
    const adverse = (sale: bigint, received: bigint) => {
      const loss = i.sellToken0
        ? (sale * price + WAD - 1n) / WAD - received
        : sale - received * price / WAD;
      return loss > 0n ? loss : 0n;
    };
    if (
      adverse(matchedSell, matchedBuy) + adverse(residualSell, residualBuy) > BigInt(i.maxActionCostQuote)
    ) {
      throw vaultLimit(d, i.vault, "Quoted execution cost exceeds the signed cap.");
    }
    if (rows.length === 2 && gross < buy(sold)) {
      throw Error("A vault receives less than its independent offer.");
    }
    needed[i.sellToken0 ? 1 : 0] += residualBuy;
    return {
      row,
      resumed: resumed.has(row.digest),
      flowSold,
      matchedSell,
      matchedBuy,
      residualSell,
      residualBuy,
      planResidualBuy,
      ...settlementAmounts(i.sellToken0, sold, gross, 0n),
    };
  });
  const call: SettlementCall = legs.length === 1
    ? { mode: "single", leg: legs[0].row, plan: { feeQuote: 0n, residualBuy: legs[0].planResidualBuy } }
    : {
      mode: "paired",
      a: legs[0].row,
      b: legs[1].row,
      plan: {
        enableCross: true,
        feeAQuote: 0n,
        feeBQuote: 0n,
        residualBuyA: legs[0].residualBuy,
        residualBuyB: legs[1].residualBuy,
      },
    };
  return { call, legs, needed, price, solver };
}
export async function solverReview(c: PublicClient, d: Deployment, rows: Instruction[], account: Address) {
  const resumed = new Map<string, bigint>();
  for (const row of rows) {
    const { preview, block, flowSold } = await reviewInstruction(c, d, row.intent, true);
    if (
      !await verifyCuratorSignature(
        c,
        d.clearinghouse,
        preview.curator,
        preview.digest,
        row.signature,
        block,
      )
    ) throw Error("Invalid curator signature.");
    if (flowSold !== null) resumed.set(row.digest, flowSold);
  }
  const current = await currentDeployment(c, d);
  const pin = { blockHash: current.verifiedBlockHash, requireCanonical: true } as const;
  if (
    rows.length === 1 && !resumed.size && rows[0].preference === "match" &&
    (rows[0].matchUntilMs ?? 0) > Date.now()
  ) {
    const peer = d.vaults.find((v) => !same(v.vault, rows[0].intent.vault))!;
    const state = await managementState(c, current, peer.vault);
    // Leave an inclusion margin for the independent fill. A closed or unavailable peer cannot match.
    if (!managementIssue(state) && BigInt(rows[0].intent.deadline) - state.time > 12n) {
      throw Error(
        "Matching window open. Review this independent fill again in " +
          Math.max(1, Math.ceil((rows[0].matchUntilMs! - Date.now()) / 1000)) + " seconds.",
      );
    }
  }
  const [price] = await c.readContract({
    ...pin,
    address: d.oracle,
    abi: referenceOracleAbi,
    functionName: "read",
  });
  const quote = quoteSettlement(d, rows, account, price, resumed);
  const funding = await Promise.all(d.currencies.map(async (address, index) => {
    const token = { ...pin, address, abi: erc20Abi } as const;
    const [balance, allowance] = await Promise.all([
      c.readContract({ ...token, functionName: "balanceOf", args: [account] }),
      c.readContract({ ...token, functionName: "allowance", args: [account, d.clearinghouse] }),
    ]);
    return { address, balance, allowance, required: quote.needed[index] };
  }));
  return { ...quote, funding, current };
}
export async function executeReviewed(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  account: Address,
  review: Awaited<ReturnType<typeof solverReview>>,
) {
  const fresh = await solverReview(c, d, review.legs.map((l) => l.row), account);
  if (fresh.price !== review.price || !same(account, review.solver)) {
    throw Error("Quote changed. Review the updated fill.");
  }
  if (fresh.funding.some((f) => f.balance < f.required || f.allowance < f.required)) {
    throw Error("Solver balance or allowance is insufficient.");
  }
  const sim = await simulateSettlement(c, fresh.current, fresh.call, account);
  if (!sim.ok) throw Error(sim.errors[0]?.detail || sim.errors[0]?.code || "Settlement simulation failed.");
  await walletGuard(w, account, d);
  return sendWithMargin(c, w, { account, chain: w.chain ?? null, to: sim.value.to, data: sim.value.data });
}
export async function approveSolver(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  account: Address,
  review: Awaited<ReturnType<typeof solverReview>>,
  index: number,
) {
  if (!same(review.solver, account)) throw Error("Connect the designated solver.");
  const fresh = await solverReview(c, d, review.legs.map((l) => l.row), account);
  const funding = fresh.funding[index];
  if (
    !funding || fresh.price !== review.price || funding.required !== review.funding[index].required ||
    funding.balance < funding.required || funding.allowance >= funding.required
  ) throw Error("Refresh the solver funding requirement.");
  const tx = {
    address: funding.address,
    abi: erc20Abi,
    functionName: "approve",
    args: [d.clearinghouse, funding.required],
  } as const;
  const { result } = await c.simulateContract({ ...tx, account });
  if (!result) throw Error("Token approval was declined.");
  await walletGuard(w, account, d);
  return sendWithMargin(c, w, {
    account,
    chain: w.chain ?? null,
    to: funding.address,
    data: encodeFunctionData(tx),
  });
}
export async function curatorControl(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  account: Address,
  vault: Address,
  action: "pause" | "resume" | "cancel" | "approve-open" | "open-five-minutes" | "revoke-open",
  nonce?: bigint,
) {
  if (!same(identity(d, vault).curator, account)) throw Error("Connect the vault curator.");
  const current = await currentDeployment(c, d);
  let data: Hex, to = vault;
  if (action === "approve-open" || action === "open-five-minutes" || action === "revoke-open") {
    const head = await c.getBlock({ blockHash: current.verifiedBlockHash });
    const until = action === "revoke-open" ? 0n : consentWindowEnd(
      head.timestamp,
      BigInt(identity(d, vault).policy.expiry),
      action === "open-five-minutes" ? 300n : MAX_OPEN_CONSENT,
    );
    data = encodeFunctionData({
      abi: strategyVaultAbi,
      functionName: "approveOpen",
      args: [Number(until)],
    });
  } else if (action === "cancel") {
    if (nonce === undefined || nonce < 0n) throw Error("Enter the nonce to cancel.");
    to = d.clearinghouse;
    data = encodeFunctionData({
      abi: pairClearinghouseAbi,
      functionName: "cancelNonce",
      args: [vault, nonce],
    });
  } else {data = encodeFunctionData({
      abi: strategyVaultAbi,
      functionName: "setManagementPaused",
      args: [action === "pause"],
    });}
  await c.call({ account, to, data });
  await walletGuard(w, account, d);
  return sendWithMargin(c, w, { account, to, data, chain: w.chain ?? null });
}

const MAX_OPEN_CONSENT = 3600n;
/** The curator's opening consent: at most an hour from the pinned block, never past the mandate expiry. */
export function consentWindowEnd(now: bigint, expiry: bigint, window = MAX_OPEN_CONSENT) {
  if (now > expiry) throw Error("The mandate has expired.");
  if (window <= 0n || window > MAX_OPEN_CONSENT) throw Error("Invalid consent duration.");
  return min(now + window, expiry);
}
const openedAtAbi = parseAbi(["function openedAt() view returns (uint48)"]);
/**
 * The earliest `validAfter` a FlowIntent may carry on a hook-referenced pair: one second after the
 * swap that opened trading (spec 4.1). Null on an external-oracle pair, before the opening, and while
 * the landed hook ABI has no `openedAt()`, in which case nothing is read.
 */
export async function flowValidAfterFloor(
  c: PublicClient,
  d: Pick<Deployment, "hook" | "referenceSource">,
  blockHash: Hash,
): Promise<bigint | null> {
  if (d.referenceSource !== "hook") return null;
  const opened = await c.readContract({
    address: d.hook,
    abi: openedAtAbi,
    functionName: "openedAt",
    blockHash,
    requireCanonical: true,
  });
  return opened ? BigInt(opened) + 1n : null;
}

export type SolverAddressCheck = { address?: Address; ens?: true; issue?: string; note?: string };
/** Why a typed solver address can't be used, or the checksummed address it resolves to. */
export function checkSolverAddress(input: string, account: Address): SolverAddressCheck {
  const value = input.trim();
  if (!value) return { issue: "Enter the solver's 0x address or ENS name." };
  if (/\.eth$/i.test(value)) return { ens: true };
  if (!/^0x/i.test(value)) return { issue: "An address starts with 0x, or enter a name ending in .eth." };
  if (value.length !== 42) return { issue: "An address is 42 characters long; this one has " + value.length + "." };
  if (!/^0x[0-9a-f]{40}$/i.test(value)) return { issue: "An address uses only 0-9 and a-f after 0x." };
  if (!isAddress(value)) {
    return { issue: "The capitalization doesn't match this address's checksum. Copy it again from its source." };
  }
  if (same(value, zeroAddress)) return { issue: "The zero address can't settle an instruction." };
  const address = getAddress(value);
  return same(address, account)
    ? { address, note: "This is your connected wallet, so you will settle the instruction yourself." }
    : { address };
}

/** ENS lookups need a configured mainnet RPC; without one the browser would fall back to a third-party public node. */
export const ensLookupAvailable = !!process.env.NEXT_PUBLIC_MAINNET_RPC_URL;

/** Resolves an ENS name on Ethereum mainnet with an 8 s limit and plain-language failures. */
export async function resolveEnsName(name: string, rpcUrl = process.env.NEXT_PUBLIC_MAINNET_RPC_URL) {
  if (!rpcUrl) throw Error("ENS lookup isn't available here. Paste the 0x address.");
  const [{ mainnet }, { normalize }] = await Promise.all([import("viem/chains"), import("viem/ens")]);
  let normalized: string;
  try {
    normalized = normalize(name.trim());
  } catch {
    throw Error("That isn't a valid ENS name.");
  }
  const resolver = createPublicClient({ chain: mainnet, transport: http(rpcUrl, { timeout: 8000, retryCount: 0 }) });
  let result: Address | null;
  try {
    result = await resolver.getEnsAddress({ name: normalized });
  } catch (e) {
    throw Error(
      e instanceof Error && /timed? ?out/i.test(e.name + " " + e.message)
        ? "The ENS lookup timed out. Try again or paste the 0x address."
        : "Ethereum mainnet couldn't be reached to resolve this name. Paste the 0x address instead.",
    );
  }
  if (!result || same(result, zeroAddress)) throw Error("This ENS name has no Ethereum address.");
  return getAddress(result);
}

export type OpenRequest = {
  id: string;
  vault: Address;
  sellToken0: boolean;
  sellAmount: bigint;
  expires: number;
  bids: number;
  awardedTo?: Address;
  /** Posted by the keeper, which awards on its 5-minute cadence; otherwise its curator awards by hand. */
  keeper?: boolean;
  /** The intent's nonce and flow id, so the desk can tell when the room has settled onchain. */
  nonce?: bigint;
  flowId?: Hex;
  /** The vault position the request was signed against; a settlement or LP change since then makes it unusable. */
  positionEpoch?: bigint;
  /** The signed intent's deadline (Unix seconds, chain time): past it, nobody can settle the request. */
  deadline?: bigint;
};
/** The public relay listing (GET /api/solver-rfqs?open=1), keeping only well-formed rows. */
export function openRequests(body: unknown): OpenRequest[] {
  const rows = body && typeof body === "object" && "requests" in body ? body.requests : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    const r = row as Record<string, unknown>;
    if (
      !r || typeof r.id !== "string" || !inviteId.test(r.id) || typeof r.vault !== "string" ||
      !isAddress(r.vault, { strict: false }) || typeof r.sellToken0 !== "boolean" ||
      typeof r.sellAmount !== "string" || !/^\d{1,78}$/.test(r.sellAmount) ||
      !Number.isSafeInteger(r.expires) || !Number.isSafeInteger(r.bids) ||
      (r.awardedTo !== undefined && (typeof r.awardedTo !== "string" || !isAddress(r.awardedTo, { strict: false })))
    ) return [];
    return [{
      id: r.id,
      vault: getAddress(r.vault),
      sellToken0: r.sellToken0,
      sellAmount: BigInt(r.sellAmount),
      expires: r.expires as number,
      bids: r.bids as number,
      ...(typeof r.awardedTo === "string" && { awardedTo: getAddress(r.awardedTo) }),
      ...(r.keeper === true && { keeper: true }),
      ...(typeof r.nonce === "string" && /^\d{1,78}$/.test(r.nonce) && typeof r.flowId === "string" && isHash(r.flowId) &&
        { nonce: BigInt(r.nonce), flowId: r.flowId as Hex }),
      ...(typeof r.positionEpoch === "string" && /^\d{1,78}$/.test(r.positionEpoch) && { positionEpoch: BigInt(r.positionEpoch) }),
      ...(typeof r.deadline === "string" && /^\d{1,20}$/.test(r.deadline) && { deadline: BigInt(r.deadline) }),
    }];
  });
}

/**
 * Rooms nobody can quote any more: the flow settled (the clearinghouse spent the intent's nonce and the vault no longer
 * rests that flow), or the vault's position changed after the request was signed. Rows whose read fails are kept.
 */
export async function closedRooms(client: Pick<PublicClient, "readContract">, clearinghouse: Address, rows: OpenRequest[]) {
  const settled = new Set<string>();
  const vaults = [...new Set(rows.filter((r) => r.positionEpoch !== undefined).map((r) => r.vault))];
  const epochs = new Map(await Promise.all(vaults.map(async (vault) => [vault, await client.readContract({
    address: vault, abi: strategyVaultAbi, functionName: "positionEpoch",
  }).catch(() => undefined)] as const)));
  for (const row of rows) {
    const now = epochs.get(row.vault);
    if (row.positionEpoch !== undefined && now !== undefined && row.positionEpoch < now) settled.add(row.id);
  }
  await Promise.all(rows.map(async (row) => {
    if (settled.has(row.id)) return;
    if (row.nonce === undefined || !row.flowId) return;
    try {
      const [used, flow] = await Promise.all([
        client.readContract({ address: clearinghouse, abi: pairClearinghouseAbi, functionName: "nonceUsed", args: [row.vault, row.nonce] }),
        client.readContract({ address: row.vault, abi: strategyVaultAbi, functionName: "flow" }),
      ]);
      const resting = flow[0] && String(flow[5]).toLowerCase() === row.flowId!.toLowerCase();
      if (used && !resting) settled.add(row.id);
    } catch { /* Unknown: keep the row. */ }
  }));
  return settled;
}

/** StrategyVault's private flowHeld slot (forge inspect StrategyVault storageLayout): unsold inventory a pause took out of the hook's allowance. */
export const flowHeldSlot = 37n;

/**
 * The amount a resting order has sold. With a zero allowance and sell claims left, a pause may hold the escrow (also
 * after a resume, which never re-approves), so the held amount is read from the vault's storage and the figure stays
 * onchain truth for every viewer.
 */
export async function flowSold(client: Pick<PublicClient, "getStorageAt">, flow: Pick<FlowState, "vault" | "blockHash" | "flow" | "claims" | "hookAllowance" | "sold">) {
  if (!flow.flow.open) return flow.sold;
  const side = flow.flow.sellToken0 ? 0 : 1;
  if (flow.hookAllowance[side] > 0n || flow.claims[side] === 0n) return flow.sold;
  const held = await client.getStorageAt({ address: flow.vault, slot: toHex(flowHeldSlot, { size: 32 }), blockHash: flow.blockHash })
    .then((raw) => raw ? BigInt(raw) : null, () => null);
  if (held === null) return null;
  const available = flow.hookAllowance[side] + held, claims = flow.claims[side];
  const unsold = available < claims ? available : claims;
  return flow.flow.sellStart >= unsold ? flow.flow.sellStart - unsold : null;
}

/** "4 min left", "1 h 5 min left" or "Expired", from Unix seconds. */
export function timeLeft(expires: number, nowSeconds: number) {
  const left = expires - nowSeconds;
  if (left <= 0) return "Expired";
  if (left < 60) return "Under a minute left";
  const minutes = Math.floor(left / 60), hours = Math.floor(minutes / 60);
  return (hours ? hours + " h " + (minutes % 60) + " min" : minutes + " min") + " left";
}

/** The EIP-191 message an awarded solver signs so the relay returns its award (the relay checks the same text). */
export function awardClaimMessage(id: string) {
  return "Vennor award claim\nRoom: " + id;
}
