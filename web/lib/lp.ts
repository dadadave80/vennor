import { currentDeployment, sendWithMargin } from "./client";
import { recentWindows } from "./block-windows";
import { referenceOracleAbi, strategyVaultAbi, type VerifiedDeployment } from "@vennor/sdk";
import {
  type Address,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  type Hash,
  keccak256,
  parseAbi,
  parseUnits,
  type PublicClient,
  toEventSelector,
  toHex,
  type WalletClient,
  zeroHash,
} from "viem";

export type Amounts = readonly [bigint, bigint];
export type LPContext = {
  client: PublicClient;
  vault: Address;
  account: Address;
  deployment: VerifiedDeployment;
};
type WalletContext = LPContext & { wallet: WalletClient };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const maxUint = (1n << 256n) - 1n;
export function amountAtoms(text: string, decimals: number) {
  if (
    !/^\d+(\.\d+)?$/.test(text) || text.length > 340 || !Number.isInteger(decimals) || decimals < 0 ||
    decimals > 255
  ) throw Error("Enter a positive decimal amount.");
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > decimals) throw Error("This amount exceeds the token’s precision.");
  const atoms = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (atoms <= 0n || atoms > maxUint) throw Error("Amount outside the supported range.");
  return atoms;
}
export function subscriptionBasket(amount0: bigint, assets: Amounts, supply: bigint) {
  if (supply <= 0n || assets[0] <= 0n || assets[1] <= 0n) throw Error("Cohort getting ready.");
  const minShares = amount0 * supply / assets[0];
  if (minShares <= 0n || minShares > maxUint) {
    throw Error("Amount cannot purchase a representable share.");
  }
  const pay = (balance: bigint) => (minShares * balance + supply - 1n) / supply;
  const max0 = pay(assets[0]), max1 = pay(assets[1]);
  if (max0 > maxUint || max1 > maxUint) throw Error("Required payment exceeds the token limit.");
  return { max0, max1, minShares };
}
/** The largest token0 amount whose basket fits both balances, or 0n when none does. */
export function maxSubscription(balances: Amounts, assets: Amounts, supply: bigint) {
  if (supply <= 0n || assets[0] <= 0n || assets[1] <= 0n) return 0n;
  const fits = (amount: bigint) => {
    try {
      const { max0, max1 } = subscriptionBasket(amount, assets, supply);
      return max0 <= balances[0] && max1 <= balances[1];
    } catch {
      return false;
    }
  };
  let lo = (assets[0] + supply - 1n) / supply;
  if (lo <= 0n || !fits(lo)) return 0n;
  let hi = balances[0] + lo + 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  // The entered amount never reads as more than the wallet holds.
  return lo > balances[0] && fits(balances[0]) ? balances[0] : lo;
}

/** Rounds a token amount down to `places` decimals, keeping it non-zero when it was. */
export function floorAmount(atoms: bigint, decimals: number, places = 6) {
  const unit = 10n ** BigInt(Math.max(decimals - places, 0));
  const floored = atoms - atoms % unit;
  return floored === 0n ? atoms : floored;
}
const scale = 18;
/** A basket estimate from the public pair snapshot, whose amounts are decimal strings. All values are in 18-decimal units. */
export function previewSubscription(amount: string, assets: readonly [string, string], supply: string) {
  const basket = subscriptionBasket(
    amountAtoms(amount, scale),
    [parseUnits(assets[0], scale), parseUnits(assets[1], scale)],
    parseUnits(supply, scale),
  );
  const total = parseUnits(supply, scale) + basket.minShares;
  return { ...basket, shareBps: Number(basket.minShares * 10_000n / total) };
}
export async function readTokenState(ctx: LPContext) {
  const { client, account, vault, deployment: d } = ctx;
  return Promise.all(d.currencies.map(async (address) => {
    const token = { address, abi: erc20Abi } as const;
    const [balance, allowance] = await Promise.all([
      client.readContract({ ...token, functionName: "balanceOf", args: [account] }),
      client.readContract({ ...token, functionName: "allowance", args: [account, vault] }),
    ]);
    return { balance, allowance };
  }));
}
export function assertFreshExit(minima: Amounts, outputs: Amounts) {
  if (outputs[0] < minima[0] || outputs[1] < minima[1]) {
    throw Error("Expected withdrawal changed. Review both minimum amounts again.");
  }
}
function selected(ctx: LPContext) {
  const identity = ctx.deployment.vaults.find((v) => same(v.vault, ctx.vault));
  if (!identity) throw Error("Unknown vault.");
  return identity;
}
const storageAbi = parseAbi(["function extsload(bytes32[] slots) view returns (bytes32[])"]);
async function positionFees(
  ctx: LPContext,
  hash: Hash,
  p: { lower: number; upper: number; liquidity: bigint },
): Promise<Amounts> {
  if (!p.liquidity) return [0n, 0n];
  // Mirror the pinned v4 StateLibrary layout and unchecked fee-growth difference.
  const base = BigInt(keccak256(encodePacked(["bytes32", "uint256"], [ctx.deployment.poolId, 6n])));
  const tick = (t: number) => BigInt(keccak256(encodePacked(["int256", "uint256"], [BigInt(t), base + 4n])));
  const key = keccak256(
    encodePacked(["address", "int24", "int24", "bytes32"], [ctx.vault, p.lower, p.upper, zeroHash]),
  );
  const pos = BigInt(keccak256(encodePacked(["bytes32", "uint256"], [key, base + 6n])));
  const lower = tick(p.lower), upper = tick(p.upper);
  const words = await ctx.client.readContract({
    address: ctx.deployment.manager,
    abi: storageAbi,
    functionName: "extsload",
    args: [
      [base, base + 1n, base + 2n, lower + 1n, lower + 2n, upper + 1n, upper + 2n, pos + 1n, pos + 2n]
        .map((slot) => toHex(slot, { size: 32 })),
    ],
    blockHash: hash,
    requireCanonical: true,
  });
  const [slot, g0, g1, l0, l1, u0, u1, b0, b1] = words.map((w) => BigInt(w));
  const current = Number(BigInt.asIntN(24, slot >> 160n));
  const fee = (g: bigint, l: bigint, u: bigint, b: bigint) =>
    BigInt.asUintN(256, (current < p.lower ? l - u : current >= p.upper ? u - l : g - l - u) - b) *
    p.liquidity / (1n << 128n);
  return [fee(g0, l0, u0, b0), fee(g1, l1, u1, b1)];
}
export async function readLP(ctx: LPContext) {
  const { client, vault, account, deployment: d } = ctx, identity = selected(ctx);
  const latest = await currentDeployment(client, d);
  const block = await client.getBlock({ blockHash: latest.verifiedBlockHash }),
    pin = { blockHash: block.hash, requireCanonical: true } as const;
  const v = { abi: strategyVaultAbi, address: vault, ...pin } as const;
  const [phase, supply, shares, assets, position, budget, paused, epoch, reference, tokens, consent] = await Promise
    .all([
      client.readContract({ ...v, functionName: "phase" }),
      client.readContract({ ...v, functionName: "totalSupply" }),
      client.readContract({ ...v, functionName: "balanceOf", args: [account] }),
      client.readContract({ ...v, functionName: "totalAssets" }),
      client.readContract({ ...v, functionName: "position" }),
      client.readContract({ ...v, functionName: "remainingBudgetQuote" }),
      client.readContract({ ...v, functionName: "managementPaused" }),
      client.readContract({ ...v, functionName: "positionEpoch" }),
      client.readContract({ ...pin, address: d.oracle, abi: referenceOracleAbi, functionName: "read" })
        .catch(() => null),
      Promise.all(d.currencies.map(async (address) => {
        const token = { address, abi: erc20Abi, ...pin } as const;
        const [idle, balance, allowance, symbol] = await Promise.all([
          client.readContract({ ...token, functionName: "balanceOf", args: [vault] }),
          client.readContract({ ...token, functionName: "balanceOf", args: [account] }),
          client.readContract({ ...token, functionName: "allowance", args: [account, vault] }),
          client.readContract({ ...token, functionName: "symbol" }).catch(() => null),
        ]);
        return { idle, balance, allowance, symbol, address };
      })),
      client.readContract({ ...v, functionName: "openConsentUntil" }),
    ]);
  const fees = await positionFees(ctx, block.hash, position).catch(() => null);
  const closed = phase === 2, setup = phase === 0, now = block.timestamp, policy = identity.policy;
  const stale = !reference || !reference[0] || !reference[2] || reference[2] > now ||
    now - reference[2] > BigInt(policy.oracleMaxAge);
  const expired = now > BigInt(policy.expiry), depositsClosed = now >= BigInt(policy.depositClose);
  let activationBlocker = !setup
    ? "Cohort already started or closed."
    : !supply
    ? "Cohort getting ready."
    : !depositsClosed
    ? "Deposits are still open."
    : paused
    ? "Management paused."
    : expired
    ? "The mandate has expired."
    : now > consent
    ? "Waiting for the curator to approve opening."
    : stale
    ? "The reference price is stale or unavailable."
    : null;
  if (!activationBlocker) {
    try {
      await client.simulateContract({
        address: vault,
        account,
        abi: strategyVaultAbi,
        functionName: "activate",
        args: [1n],
        blockNumber: block.number,
      });
      if ((await client.getBlock({ blockNumber: block.number })).hash !== block.hash) {
        throw Error("Snapshot changed.");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      const blockers: Record<string, string> = {
        InvalidReference: "The reference price or pool price is outside the mandate.",
        InvalidRange: "The initial range exceeds the current mandate limits.",
        InventoryLimitExceeded: "The resulting asset mix exceeds the mandate.",
        UnreconciledLoss: "Activation exceeds the rounding allowance.",
        HookNotSealed: "Cohort getting ready.",
        OpenNotApproved: "Waiting for the curator to approve opening.",
      };
      activationBlocker = Object.entries(blockers).find(([code]) => message.includes(code))?.[1] ??
        "Activation simulation failed. Refresh before starting.";
    }
  }
  return {
    identity,
    block,
    phase,
    supply,
    shares,
    assets,
    position,
    budget,
    paused,
    epoch,
    reference,
    tokens,
    openConsentUntil: consent,
    fees,
    closed,
    setup,
    expired,
    stale,
    depositsClosed,
    activationBlocker,
  };
}
export type LPSnapshot = Awaited<ReturnType<typeof readLP>>;
export async function previewExit(ctx: LPContext, shares: bigint, blockHash?: Hash): Promise<Amounts> {
  selected(ctx);
  if (shares <= 0n) throw Error("Enter a positive share amount.");
  const data = encodeFunctionData({
    abi: strategyVaultAbi,
    functionName: "exit",
    args: [shares, ctx.account, 0n, 0n],
  });
  const request = { to: ctx.vault, account: ctx.account, data };
  const latest = await currentDeployment(ctx.client, ctx.deployment);
  const reply = await ctx.client.call({
    ...request,
    blockHash: blockHash ?? latest.verifiedBlockHash,
    requireCanonical: true,
  });
  if (!reply.data) throw Error("Withdrawal simulation returned no amounts.");
  return decodeFunctionResult({ abi: strategyVaultAbi, functionName: "exit", data: reply.data });
}
export type LPAction =
  | { kind: "approve"; index: 0 | 1; basket: ReturnType<typeof subscriptionBasket> }
  | { kind: "subscribe"; basket: ReturnType<typeof subscriptionBasket> }
  | { kind: "activate" }
  | { kind: "exit"; shares: bigint; minima: Amounts };
async function walletBinding(ctx: WalletContext) {
  const [walletChain, selectedAccount] = await Promise.all([
    ctx.wallet.getChainId(),
    ctx.wallet.getAddresses(),
  ]);
  if (walletChain !== ctx.deployment.chainId) {
    throw Error("Switch to chain " + ctx.deployment.chainId + ".");
  }
  if (!selectedAccount[0] || !same(selectedAccount[0], ctx.account)) {
    throw Error("Wallet account changed. Reconnect and review.");
  }
}
export async function sendLP(ctx: WalletContext, action: LPAction, valid = () => true) {
  const s = await readLP(ctx), { account, client, wallet, vault } = ctx;
  const v = { address: vault, abi: strategyVaultAbi, account } as const;
  async function send(request: Parameters<WalletClient["writeContract"]>[0]) {
    await Promise.all([walletBinding(ctx), currentDeployment(client, ctx.deployment)]);
    if (!valid()) throw Error("Vault or account changed. Review again.");
    const { address: to, abi, functionName, args } = request;
    const data = encodeFunctionData({ abi, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
    return sendWithMargin(client, wallet, { account, chain: wallet.chain ?? null, to, data });
  }
  if (action.kind === "exit") {
    if (action.shares > s.shares || s.closed) throw Error("Insufficient shares or closed cohort.");
    const output = await previewExit(ctx, action.shares, s.block.hash);
    assertFreshExit(action.minima, output);
    const { request } = await client.simulateContract({
      ...v,
      functionName: "exit",
      args: [action.shares, account, action.minima[0], action.minima[1]],
    });
    return send(request);
  }
  if (action.kind === "activate") {
    if (s.activationBlocker) throw Error(s.activationBlocker);
    const trial = await client.simulateContract({ ...v, functionName: "activate", args: [1n] });
    const { request } = await client.simulateContract({
      ...v,
      functionName: "activate",
      args: [trial.result],
    });
    return send(request);
  }
  if (!s.setup || s.depositsClosed || !s.supply) throw Error("Subscriptions are closed.");
  const { max0, max1, minShares } = action.basket;
  const fresh = subscriptionBasket(max0, s.assets, s.supply);
  if (fresh.max0 !== max0 || fresh.max1 !== max1 || fresh.minShares !== minShares) {
    throw Error("The subscription basket changed. Refresh and review.");
  }
  if (action.kind === "approve") {
    const amount = action.index === 0 ? max0 : max1;
    if (s.tokens[action.index].allowance >= amount) throw Error("This token is already approved.");
    const { request, result } = await client.simulateContract({
      address: ctx.deployment.currencies[action.index],
      abi: erc20Abi,
      functionName: "approve",
      args: [vault, amount],
      account,
    });
    if (!result) throw Error("Token approval declined.");
    return send(request);
  }
  if (s.tokens[0].allowance < max0 || s.tokens[1].allowance < max1) {
    throw Error("Approve both required token amounts.");
  }
  const { request } = await client.simulateContract({
    ...v,
    functionName: "deposit",
    args: [max0, max1, minShares, account],
  });
  return send(request);
}
export async function confirmedLP(client: PublicClient, hash: Hash) {
  let repriced: Hash | undefined, changed = false;
  const receipt = await client.waitForTransactionReceipt({
    hash, timeout: 120_000,
    onReplaced(event) {
      if (event.reason === "repriced") repriced = event.transaction.hash;
      else changed = true;
    },
  });
  if (changed) throw Error("Your wallet cancelled or replaced this action. Check the replacement before retrying.");
  if (receipt.status !== "success") throw Error("Transaction reverted.");
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (block.hash !== receipt.blockHash || (receipt.transactionHash !== hash && receipt.transactionHash !== repriced)) {
    throw Error("Transaction confirmation changed. Refresh.");
  }
  return receipt;
}

const modify = parseAbi([
  "event ModifyLiquidity(bytes32 indexed id,address indexed sender,int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt)",
])[0];
/** Fee collection is the manager payment for a zero-liquidity modification, before principal removal. */
export async function recentCollectedFees(
  ctx: LPContext,
  head: { number: bigint; hash: Hash },
): Promise<Amounts> {
  const { client, deployment: d, vault } = ctx;
  const logs = (await Promise.all(recentWindows(head.number).map(range => client.getLogs({
    address: d.manager,
    event: modify,
    args: { id: d.poolId, sender: vault },
    ...range,
    strict: true,
  })))).flat();
  const fees: [bigint, bigint] = [0n, 0n];
  const pokes = logs.filter((l) => l.args.liquidityDelta === 0n);
  const hashes = [...new Set(pokes.map((l) => l.transactionHash))];
  if (hashes.length > 64) throw Error("Receipt history limit exceeded.");
  for (const hash of hashes) {
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ]);
    if (
      !tx.to || ![vault, d.clearinghouse].some((a) => same(a, tx.to!)) || receipt.status !== "success"
    ) throw Error("Collection trace unavailable.");
    for (const poke of pokes.filter((l) => l.transactionHash === hash)) {
      if (receipt.blockHash !== poke.blockHash) throw Error("Collection history changed.");
      for (const log of receipt.logs) {
        if (log.logIndex <= poke.logIndex) continue;
        // A different manager action or any other transfer ends this specific fee collection.
        const n = d.currencies.findIndex((a) => same(a, log.address));
        if (n < 0 || log.topics[0] !== toEventSelector("Transfer(address,address,uint256)")) break;
        const move = decodeEventLog({
          abi: erc20Abi,
          eventName: "Transfer",
          data: log.data,
          topics: log.topics,
          strict: true,
        }).args;
        if (!same(move.from, d.manager) || !same(move.to, vault)) break;
        fees[n] += move.value;
      }
    }
  }
  if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash) {
    throw Error("Collection history changed.");
  }
  return fees;
}
