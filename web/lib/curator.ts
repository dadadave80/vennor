import { currentDeployment } from "./client";
import {
  type Address,
  erc20Abi,
  getAddress,
  type Hash,
  type Hex,
  isAddress,
  type PublicClient,
  type WalletClient,
  zeroAddress,
} from "viem";
import {
  hashIntent,
  type Intent,
  pairClearinghouseAbi,
  previewIntent,
  referenceOracleAbi,
  settlementAmounts,
  type SettlementCall,
  simulateSettlement,
  strategyVaultAbi,
  type VerifiedDeployment,
  verifyCuratorSignature,
} from "@vennor/sdk";

type Deployment = VerifiedDeployment;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const WAD = 10n ** 18n;
const min = (a: bigint, b: bigint) => a < b ? a : b;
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
  onTransaction: (hash: Hash) => void;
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
  if (s.time < s.last + BigInt(s.v.policy.minRebalanceInterval)) {
    return "The rebalance interval has not elapsed.";
  }
  return null;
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
  return Error("This update exceeds " + name + "’s limit. Neither vault was changed. " + detail);
}
export function checkInstruction(i: Intent, s: ManagementState, d: Deployment) {
  const issue = managementIssue(s);
  if (issue) throw Error(issue);
  if (!same(i.vault, s.v.vault) || !same(i.poolId, d.poolId) || !same(i.policyHash, s.v.policyHash)) {
    throw Error("Instruction belongs to a different vault, pool or policy.");
  }
  if (BigInt(i.positionEpoch) !== s.epoch) {
    throw Error("This instruction needs to be refreshed. The vault position epoch changed.");
  }
  if (
    BigInt(i.deadline) < s.time || BigInt(i.deadline) > BigInt(s.v.policy.expiry) ||
    BigInt(i.validAfter) > s.time
  ) {
    throw Error(
      "This instruction needs to be refreshed. Its execution window is outside current mandate time.",
    );
  }
  if (BigInt(i.minPriceWad) > s.reference[0] || BigInt(i.maxPriceWad) < s.reference[0]) {
    throw Error("Reference price is outside the signed band.");
  }
  const width = i.upper - i.lower, p = s.v.policy;
  if (
    i.lower < -887272 || i.upper > 887272 || i.lower % d.tickSpacing || i.upper % d.tickSpacing ||
    width < p.minWidth || width > p.maxWidth ||
    Math.abs(i.lower + i.upper - 2 * s.reference[1]) > 2 * p.maxCenterDeviation
  ) throw vaultLimit(d, i.vault, "Proposed range exceeds the mandate.");
  if (BigInt(i.sellAmount) > s.assets[i.sellToken0 ? 0 : 1]) {
    throw Error("This instruction needs to be refreshed. Its sell quantity exceeds current vault inventory.");
  }
  if (BigInt(i.maxActionCostQuote) > s.budget) {
    throw Error("This instruction needs to be refreshed. The remaining cost budget is below the signed cap.");
  }
  if (BigInt(i.maxExplicitFeeQuote) > BigInt(i.maxActionCostQuote)) {
    throw vaultLimit(d, i.vault, "Maximum explicit fee exceeds the action cost limit.");
  }
}
export async function reviewInstruction(c: PublicClient, d: Deployment, i: Intent) {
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
  if (used) throw Error("This nonce was filled or cancelled. Review a new instruction.");
  checkInstruction(i, state, d);
  return {
    preview,
    state,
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
export function quoteSettlement(d: Deployment, rows: Instruction[], solver: Address, price: bigint) {
  if (rows.length < 1 || rows.length > 2 || price <= 0n) {
    throw Error("Choose one instruction or two compatible vaults.");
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
      sold = BigInt(i.sellAmount),
      matchedSell = i.sellToken0 ? matched0 : matched1,
      matchedBuy = i.sellToken0 ? matched1 : matched0;
    const residualSell = sold - matchedSell;
    // Both modes use the same manually offered solver spread. Gas is borne by the solver.
    const buy = (sell: bigint) =>
      sell * (i.sellToken0 ? price : WAD) * 9985n / ((i.sellToken0 ? WAD : price) * 10000n);
    const residualBuy = buy(residualSell), gross = matchedBuy + residualBuy;
    if (
      price < BigInt(i.minPriceWad) || price > BigInt(i.maxPriceWad) || gross < BigInt(i.minBuyAmount) ||
      (residualSell > 0n && residualBuy === 0n)
    ) throw vaultLimit(d, i.vault, "Quoted fill misses a signed price or output limit.");
    // The clearinghouse charges adverse rounding on matched and residual flows independently.
    const adverse = (sale: bigint, received: bigint) => {
      const loss = i.sellToken0 ? (sale * price + WAD - 1n) / WAD - received : sale - received * price / WAD;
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
      matchedSell,
      matchedBuy,
      residualSell,
      residualBuy,
      ...settlementAmounts(i.sellToken0, sold, gross, 0n),
    };
  });
  const call: SettlementCall = legs.length === 1
    ? { mode: "single", leg: legs[0].row, plan: { feeQuote: 0n, residualBuy: legs[0].residualBuy } }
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
  for (const row of rows) {
    const { preview, block } = await reviewInstruction(c, d, row.intent);
    if (
      !await verifyCuratorSignature(c, d.clearinghouse, preview.curator, preview.digest, row.signature, block)
    ) throw Error("Invalid curator signature.");
  }
  const current = await currentDeployment(c, d);
  const pin = { blockHash: current.verifiedBlockHash, requireCanonical: true } as const;
  if (rows.length === 1 && rows[0].preference === "match" && (rows[0].matchUntilMs ?? 0) > Date.now()) {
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
  const quote = quoteSettlement(d, rows, account, price);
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
  return w.sendTransaction({ account, chain: w.chain ?? null, to: sim.value.to, data: sim.value.data });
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
  await walletGuard(w, account, d);
  return w.writeContract({
    account,
    chain: w.chain ?? null,
    address: funding.address,
    abi: erc20Abi,
    functionName: "approve",
    args: [d.clearinghouse, funding.required],
  });
}
export async function curatorControl(
  c: PublicClient,
  w: WalletClient,
  d: Deployment,
  account: Address,
  vault: Address,
  action: "pause" | "resume" | "cancel",
  nonce?: bigint,
) {
  if (!same(identity(d, vault).curator, account)) throw Error("Connect the vault curator.");
  await currentDeployment(c, d);
  await walletGuard(w, account, d);
  const common = { account, chain: w.chain ?? null };
  if (action === "cancel") {
    if (nonce === undefined || nonce < 0n) throw Error("Enter the nonce to cancel.");
    return w.writeContract({
      ...common,
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "cancelNonce",
      args: [vault, nonce],
    });
  }
  return w.writeContract({
    ...common,
    address: vault,
    abi: strategyVaultAbi,
    functionName: "setManagementPaused",
    args: [action === "pause"],
  });
}
