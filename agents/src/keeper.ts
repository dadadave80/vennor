import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  type Hash,
  type Hex,
  http,
  keccak256,
  type LocalAccount,
  type PublicClient,
} from "viem";
import {
  type ExternalAward,
  externalAwardTypedData,
  type ExternalQuote,
  externalQuoteAmounts,
  externalQuoteDigest,
  type ExternalRfq,
  externalRfqTypedData,
  flowIntentTypedData,
  hashFlowIntent,
  hashIntent,
  type Intent,
  type IntentDomain,
  intentTypedData,
  keeperCentre,
  keeperCentres,
  keeperRecipe,
  keeperSellsToken0,
  keeperTerms,
  parseExternalAward,
  parseExternalQuote,
  parseExternalRfq,
  readFlowState,
  simulateSettlement,
  strategyVaultAbi,
  type VerifiedDeployment,
  verifyDeployment,
  verifyExternalAward,
  verifyExternalQuote,
  verifyExternalRfq,
} from "@vennor/sdk";
import { VaultReader } from "./chain";

const WAD = 10n ** 18n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * The flow the keeper rests is keeperRecipe in the SDK (sdk/src/keeper-recipe.ts), mirrored by
 * script/DemoLifecycle.s.sol _intent: vault A sells 2 tokens for one hour, nonce equal to validAfter, inside a band of
 * ±0.5% centred on the reference price when it opens, so an order can rest at any price inside the position range.
 * The keeper rebuilds the intent of any flow it or the operator runbook opened from the vault's flow record alone.
 */
export { keeperRecipe, keeperSellsToken0 };

export const keeperLimits = {
  /** A flow this close to its deadline is closed and replaced. */
  closeMarginSeconds: 300n,
  /** Must match keeperMinWei in web/lib/pair-observer.ts. */
  minEthWei: 5_000_000_000_000_000n,
  /** Well inside the web check's quiet window (keeperQuietSeconds, 90 minutes). */
  heartbeatSeconds: 1800,
  /** A quote must leave the solver this long to approve and settle after the award. */
  quoteLifeSeconds: 120n,
} as const;

export type VaultView = {
  now: bigint;
  vault: Address;
  curator: Address;
  policyHash: Hash;
  poolId: Hash;
  phase: "Setup" | "Active" | "Closed";
  paused: boolean;
  tradingOpen: boolean;
  openedAt: bigint;
  epoch: bigint;
  position: { lower: number; upper: number };
  lastRebalanceAt: bigint;
  policy: { minRebalanceInterval: bigint; maxSpotDeviation: number; expiry: bigint; maxIdleBps: number };
  spotTick: number;
  referenceTick: number;
  referencePriceWad: bigint;
  /** What is left of the vault's management cost budget, in token1 atoms. */
  remainingBudgetQuote: bigint;
  /** totalAssets, in token atoms. */
  assets: readonly [bigint, bigint];
  /** As StrategyVault._idle: the vault's ERC-20 balances, plus its PoolManager claims while a flow is open. */
  idle: readonly [bigint, bigint];
  /** priceWad is the reference the vault loaded when the flow opened. remaining is null when the amount sold cannot be read (a pause withdrew the escrow). */
  flow: { open: boolean; sellToken0: boolean; deadline: bigint; sellStart: bigint; priceWad: bigint; id: Hash; remaining: bigint | null };
};

export interface KeeperChain {
  account: Address;
  domain: IntentDomain;
  observe(): Promise<VaultView>;
  balance(): Promise<bigint>;
  /** Unix seconds of the keeper's latest sent transaction; null when it has sent none; undefined when unknown. */
  lastSentAt(): Promise<number | null | undefined>;
  openFlow(intent: Intent): Promise<Hash>;
  closeFlow(): Promise<Hash>;
  heartbeat(): Promise<Hash>;
  signRfq(intent: Intent): Promise<ExternalRfq>;
  /** Signature, deployment and solver-funding checks of a quote at the current block; null when it passes. */
  quoteSignatureProblem(rfq: ExternalRfq, quote: ExternalQuote): Promise<string | null>;
  quoteDigest(quote: ExternalQuote): Hash;
  signAward(rfq: ExternalRfq, quote: ExternalQuote): Promise<ExternalAward>;
  wait(seconds: number): Promise<void>;
}

export interface KeeperRelay {
  publish(rfq: ExternalRfq, createKey: string): Promise<string>;
  room(id: string): Promise<{ quotes: ExternalQuote[]; awardedTo?: string }>;
  award(id: string, award: ExternalAward): Promise<void>;
}

export type TickOptions = {
  chain: KeeperChain;
  relay?: KeeperRelay;
  createKey?: string;
  /** Quote digest to the wall-clock second the keeper first saw it, carried between runs. */
  firstSeen: Record<string, number>;
  /** Wall-clock unix seconds. */
  clock: () => number;
  awardGraceSeconds: number;
  /** The longest in-run wait for minRebalanceInterval before deferring the open to the next run. */
  maxWaitSeconds: number;
  dryRun?: boolean;
  log?: (line: string) => void;
};

export type TickReport = { actions: string[]; notes: string[]; problems: string[]; roomId?: string };

export function keeperIntent(
  view: VaultView,
  validAfter: bigint,
  sellAmount: bigint = keeperRecipe.sellAmount,
  sellToken0 = true,
  centre = keeperCentre(view.referencePriceWad),
): Intent {
  const r = keeperRecipe, terms = keeperTerms(centre, sellToken0, sellAmount);
  return {
    vault: view.vault,
    poolId: view.poolId,
    policyHash: view.policyHash,
    positionEpoch: String(view.epoch),
    nonce: String(validAfter),
    validAfter: String(validAfter),
    deadline: String(validAfter + r.ttl),
    lower: view.position.lower,
    upper: view.position.upper,
    sellToken0,
    sellAmount: String(sellAmount),
    minBuyAmount: String(terms.minBuyAmount),
    minLiquidity: "1",
    maxActionCostQuote: String(r.maxActionCost),
    maxExplicitFeeQuote: "0",
    minPriceWad: String(terms.minPriceWad),
    maxPriceWad: String(terms.maxPriceWad),
  };
}

/** Total and idle value in token1 atoms at the reference, and idle as basis points of the total. */
export function idleShare(view: Pick<VaultView, "referencePriceWad" | "assets" | "idle">) {
  const p = view.referencePriceWad;
  const total = view.assets[0] * p / WAD + view.assets[1], idle = view.idle[0] * p / WAD + view.idle[1];
  return { total, idle, bps: total === 0n ? 0n : idle * 10_000n / total };
}

/** Why idle inventory needs a curator rebalance before openFlow reverts InventoryLimitExceeded, or null. */
export function idleProblem(view: Pick<VaultView, "referencePriceWad" | "assets" | "idle" | "policy">) {
  const { bps } = idleShare(view), limit = BigInt(view.policy.maxIdleBps);
  if (bps <= limit - keeperRecipe.idleMarginBps) return null;
  return "Idle inventory near maxIdleBps: " + bps + " bps of the vault is idle against a limit of " + limit +
    " bps. Run a curator rebalance before every new flow reverts InventoryLimitExceeded.";
}

/** Why the vault cannot pay a solver settlement at the keeper's signed cost cap, or null. */
export function budgetProblem(view: Pick<VaultView, "remainingBudgetQuote">) {
  if (view.remainingBudgetQuote >= keeperRecipe.maxActionCost) return null;
  return "Solver budget exhausted: the vault's remaining management cost budget " + formatWad(view.remainingBudgetQuote) +
    " token1 is below the keeper's signed cap of " + formatWad(keeperRecipe.maxActionCost) +
    ", so no solver can settle. Flows still rest for public fills; publishing solver requests is skipped.";
}

/**
 * The intent of the open flow when it follows the keeper recipe, else null (a flow someone signed differently). The
 * band's centre is not stored on chain, so each centre the flow's opening reference allows is tried, nearest first,
 * until one hashes to the flow id. The deadline the vault stores is the signed one unless the mandate expiry cut it.
 */
export function restingIntent(view: VaultView, domain: IntentDomain): Intent | null {
  const f = view.flow;
  if (!f.open || f.deadline < keeperRecipe.ttl || f.priceWad === 0n) return null;
  for (const centre of keeperCentres(f.priceWad)) {
    const intent = keeperIntent(view, f.deadline - keeperRecipe.ttl, f.sellStart, f.sellToken0, centre);
    if (same(hashFlowIntent(intent, domain), f.id)) return intent;
  }
  return null;
}

/**
 * Why the keeper holds back from resting any flow, or null: the pool spot is too far from the reference for the vault
 * to load it (gap: it clears as the reference catches up at one tick a second), or the reference has left the vault's
 * position range.
 */
export function driftReason(view: VaultView) {
  const gap = Math.abs(view.spotTick - view.referenceTick);
  if (gap > view.policy.maxSpotDeviation) {
    return { gap: true, reason: "Pool spot is " + gap + " ticks from the reference, beyond the mandate's maxSpotDeviation of " +
      view.policy.maxSpotDeviation + "." };
  }
  if (view.referenceTick < view.position.lower || view.referenceTick >= view.position.upper) {
    return { gap: false, reason: "The reference tick " + view.referenceTick + " is outside the vault's position range " +
      view.position.lower + " to " + view.position.upper + "." };
  }
  return null;
}

/** True when the reference has left the band the resting flow was signed with, so no solver can settle it. */
export function outsideSignedBand(view: Pick<VaultView, "referencePriceWad">, intent: Intent) {
  return view.referencePriceWad < BigInt(intent.minPriceWad) || view.referencePriceWad > BigInt(intent.maxPriceWad);
}

function formatWad(value: bigint) {
  const whole = value / WAD, fraction = (value % WAD).toString().padStart(18, "0").slice(0, 4);
  return whole + "." + fraction;
}

/** The terms a solver's desk re-checks after the award, so an award never goes to a quote it would refuse. */
export function quoteTermsProblem(rfq: ExternalRfq, quote: ExternalQuote, view: VaultView): string | null {
  const intent = rfq.intent, remaining = view.flow.remaining;
  if (remaining === null || remaining <= 0n) return "the flow has no readable remainder";
  if (BigInt(quote.remainingSell) !== remaining) return "quoted for a remainder public fills have changed";
  if (BigInt(quote.expiresAt) < view.now + keeperLimits.quoteLifeSeconds) return "expires before a solver could settle";
  const total = BigInt(intent.sellAmount);
  let required: bigint;
  try {
    required = externalQuoteAmounts(total, BigInt(quote.remainingSell), BigInt(quote.offeredBuy), remaining).required;
  } catch {
    return "invalid amounts";
  }
  if (required < ceil(BigInt(intent.minBuyAmount) * remaining, total)) return "below the signed minimum output";
  const price = view.referencePriceWad;
  const loss = intent.sellToken0 ? ceil(remaining * price, WAD) - required : remaining - required * price / WAD;
  if (loss > BigInt(intent.maxActionCostQuote)) return "costs the vault more than the signed action cost";
  return null;
}

/** The relay ranks offers per unit of the remainder; this is the same comparison. */
const beats = (a: ExternalQuote, b: ExternalQuote) =>
  BigInt(a.offeredBuy) * BigInt(b.remainingSell) > BigInt(b.offeredBuy) * BigInt(a.remainingSell);

/** One idempotent pass. Chain work runs first, so a relay outage never stops the flow from resting. */
export async function keeperTick(o: TickOptions): Promise<TickReport> {
  const report: TickReport = { actions: [], notes: [], problems: [] };
  const log = o.log ?? (() => {});
  const act = (line: string) => { report.actions.push(line); log(line); };
  const note = (line: string) => { report.notes.push(line); log(line); };
  const problem = (line: string) => { report.problems.push(line); log("PROBLEM: " + line); };
  const { chain } = o;
  let sent = false;

  let view = await chain.observe();
  if (!same(view.curator, chain.account)) {
    problem("The keeper key " + chain.account + " is not the curator " + view.curator + " of vault " + view.vault + ".");
    return report;
  }
  if (view.phase === "Setup") {
    note("Vault " + view.vault + " is still in Setup. Activate the pair (runbook step 4); the keeper waits.");
    return report;
  }
  if (view.phase === "Closed") {
    problem("Vault " + view.vault + " is Closed. Nothing can rest on it.");
    return report;
  }
  if (view.now >= view.policy.expiry) {
    problem("The mandate expired at " + new Date(Number(view.policy.expiry) * 1000).toISOString() + ".");
    return report;
  }
  if (view.paused) {
    problem("Management is paused on " + view.vault + ". The keeper never unpauses; the curator must.");
    return report;
  }
  if (!view.tradingOpen) {
    note("Trading has not opened yet (runbook step 5). The keeper waits.");
    return report;
  }

  try {
    const drift = driftReason(view);
    let resting = restingIntent(view, chain.domain);
    let free = !view.flow.open;
    if (view.flow.open) {
      const left = view.flow.deadline - view.now;
      const why = drift ? "the price drifted"
        : left <= keeperLimits.closeMarginSeconds ? (left <= 0n ? "it lapsed" : "it ends in " + left + " s")
        : view.flow.remaining === 0n ? "nothing is left for swaps to fill (public swaps bought it all, or a pause withdrew the rest)"
        : resting && outsideSignedBand(view, resting) ? "the reference left its signed band, so the band moves with the price"
        : null;
      if (why) {
        if (o.dryRun) act("Would close flow " + view.flow.id + " because " + why + ".");
        else {
          const hash = await chain.closeFlow();
          sent = true;
          act("Closed flow " + view.flow.id + " because " + why + ": " + hash);
          view = await chain.observe();
        }
        resting = null;
        free = true;
      } else if (!resting) {
        note("Flow " + view.flow.id + " was not signed with the keeper recipe. It stays until it nears its deadline.");
      } else {
        note("Flow " + view.flow.id + " rests until " + iso(view.flow.deadline) + " with " + view.flow.remaining + " atoms left.");
      }
    }
    if (drift) {
      problem(drift.reason + " The keeper closed any open flow and opens none until " + (drift.gap
        ? "the reference catches up with the spot, at one tick a second. No action is needed."
        : "the price is back inside the range. It never pauses. Recovery: docs/DEMO-REDEPLOY.md, Keeper, \"Price stuck outside the position range\"."));
    } else if (free) {
      const opened = await openWhenAllowed(o, view, sent, act, note, problem);
      if (opened) {
        resting = opened.intent;
        sent ||= opened.sent;
        view = await chain.observe();
      }
    }

    if (!o.dryRun && !sent) {
      const last = await chain.lastSentAt();
      const known = last === undefined && view.flow.open && resting
        ? Number(view.flow.deadline - keeperRecipe.ttl)
        : last ?? undefined;
      const age = known === undefined ? undefined : Number(view.now) - known;
      if (age === undefined || age > keeperLimits.heartbeatSeconds) {
        const hash = await chain.heartbeat();
        act("Sent a heartbeat (0 ETH to itself) because the last keeper transaction is " +
          (age === undefined ? "unknown" : age + " s old") + ": " + hash);
      }
    } else if (o.dryRun) note("Dry run: no heartbeat check.");

    const wei = await chain.balance();
    if (wei < keeperLimits.minEthWei) {
      problem("Keeper balance " + formatWad(wei) + " ETH is below 0.005 ETH. Send it ETH; the app shows the keeper offline.");
    }

    const idle = idleProblem(view);
    if (idle) problem(idle);
    const budget = budgetProblem(view);
    if (budget) problem(budget);
    if (o.relay && resting && view.flow.open && (view.flow.remaining ?? 0n) > 0n) {
      if (!budget) await relayStep(o, o.relay, resting, view, report, act, note, problem);
    } else if (!o.relay) note("No relay configured, so no solver request was published.");
  } catch (error) {
    problem(message(error));
  }
  return report;
}

async function openWhenAllowed(
  o: TickOptions,
  view: VaultView,
  sent: boolean,
  act: (s: string) => void,
  note: (s: string) => void,
  problem: (s: string) => void,
): Promise<{ intent: Intent | null; sent: boolean } | null> {
  const { chain } = o;
  if (view.now + keeperRecipe.ttl > view.policy.expiry) {
    problem("A one-hour flow would outlive the mandate, which expires at " + iso(view.policy.expiry) + ".");
    return null;
  }
  const earliest = maxBig(view.lastRebalanceAt + view.policy.minRebalanceInterval, view.openedAt + 1n);
  if (view.now < earliest) {
    const wait = Number(earliest - view.now) + 2;
    if (o.dryRun) {
      act("Would wait " + wait + " s (minRebalanceInterval) and then open a new flow.");
      return null;
    }
    if (wait > o.maxWaitSeconds) {
      note("The vault refuses a new flow until " + iso(earliest) + " (minRebalanceInterval). The next run opens it.");
      return null;
    }
    note("Waiting " + wait + " s for minRebalanceInterval" + (sent ? " after the close" : "") + ".");
    await chain.wait(wait);
    view = await chain.observe();
    if (view.flow.open) return { intent: restingIntent(view, chain.domain), sent: false };
    if (view.now < earliest) {
      note("The chain clock has not reached " + iso(earliest) + " yet. The next run opens the flow.");
      return null;
    }
  }
  const intent = keeperIntent(view, view.now, keeperRecipe.sellAmount, keeperSellsToken0(view));
  if (o.dryRun) {
    act("Would open a flow selling " + formatWad(BigInt(intent.sellAmount)) + (intent.sellToken0 ? " token0" : " token1") +
      " until " + iso(BigInt(intent.deadline)) + ".");
    return null;
  }
  const hash = await chain.openFlow(intent);
  act("Opened flow " + hashFlowIntent(intent, chain.domain) + " selling " + (intent.sellToken0 ? "token0" : "token1") + " until " + iso(BigInt(intent.deadline)) + ": " + hash);
  return { intent, sent: true };
}

async function relayStep(
  o: TickOptions,
  relay: KeeperRelay,
  intent: Intent,
  view: VaultView,
  report: TickReport,
  act: (s: string) => void,
  note: (s: string) => void,
  problem: (s: string) => void,
) {
  const { chain } = o;
  try {
    if (o.dryRun) {
      act("Would publish the resting flow as a public solver request and award a quote older than " +
        o.awardGraceSeconds + " s.");
      return;
    }
    if (!o.createKey) throw Error("No relay create key.");
    const rfq = await chain.signRfq(intent);
    const id = await relay.publish(rfq, o.createKey);
    report.roomId = id;
    note("Public solver request " + id + " is listed for " + view.flow.remaining + " atoms.");
    const room = await relay.room(id);
    if (room.awardedTo) {
      note("Request " + id + " is already awarded to " + room.awardedTo + ".");
      return;
    }
    const now = o.clock();
    const valid: ExternalQuote[] = [];
    for (const quote of room.quotes) {
      const digest = chain.quoteDigest(quote);
      o.firstSeen[digest] ??= now;
      const why = quoteTermsProblem(rfq, quote, view) ?? await chain.quoteSignatureProblem(rfq, quote);
      if (why) note("Skipped quote " + digest + " from " + quote.solver + ": " + why + ".");
      else valid.push(quote);
    }
    const ripe = valid.filter((q) => now - o.firstSeen[chain.quoteDigest(q)]! >= o.awardGraceSeconds);
    if (!ripe.length) {
      if (valid.length) note(valid.length + " valid quote(s) wait out the " + o.awardGraceSeconds + " s grace period.");
      return;
    }
    const best = ripe.reduce((a, b) => beats(b, a) ? b : a);
    const award = await chain.signAward(rfq, best);
    await relay.award(id, award);
    act("Awarded request " + id + " to " + best.solver + " for " + best.offeredBuy + " atoms.");
  } catch (error) {
    problem("Relay: " + message(error));
  }
}

const maxBig = (a: bigint, b: bigint) => a > b ? a : b;
const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();
export function message(error: unknown) {
  if (error instanceof Error) return (error as { shortMessage?: string }).shortMessage ?? error.message;
  return String(error);
}

/** Stable across runs and restarts, so re-publishing returns the same room (the relay refuses a changed creator). */
export async function relayCreateKey(account: LocalAccount, configured?: string) {
  if (configured) {
    if (!/^[a-f0-9]{64}$/i.test(configured)) throw Error("KEEPER_CREATE_KEY must be 64 hex characters.");
    return configured.toLowerCase();
  }
  return keccak256(await account.signMessage({ message: "Vennor keeper relay create key v1" })).slice(2);
}

export function keeperExplorerUrl(base: string, keeper: Address) {
  return base + "/api/v2/addresses/" + keeper + "/transactions?filter=from";
}

/** The same read and the same first-sent-item rule as latestKeeperTx in web/lib/pair-observer.ts. */
export async function explorerLastSent(base: string, keeper: Address, fetcher: typeof fetch = fetch) {
  try {
    const response = await fetcher(keeperExplorerUrl(base, keeper), { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return undefined;
    const body = await response.json() as { items?: { timestamp?: string; from?: { hash?: string } }[] };
    if (!Array.isArray(body.items)) return undefined;
    const sent = body.items.find((tx) => tx.from?.hash?.toLowerCase() === keeper.toLowerCase());
    if (!sent) return null;
    const at = Date.parse(sent.timestamp ?? "");
    return Number.isFinite(at) ? Math.floor(at / 1000) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads, signs and sends against one verified deployment. Every write is simulated before it is sent. */
export function viemKeeperChain(options: {
  rpcUrl: string;
  manifest: unknown;
  account: LocalAccount;
  domain: IntentDomain;
  explorer?: string;
}): KeeperChain {
  const { account, manifest } = options;
  const client = createPublicClient({ transport: http(options.rpcUrl, { batch: { batchSize: 16 }, retryCount: 2, timeout: 20_000 }),
    cacheTime: 0,
  });
  const reader = new VaultReader(client as PublicClient, manifest, { input: "operator-supplied", execution: "public-testnet" });
  async function verified(): Promise<VerifiedDeployment> {
    const result = await verifyDeployment(client as PublicClient, manifest);
    if (!result.ok) throw Error("The manifest does not match the chain: " + JSON.stringify(result.errors.slice(0, 2)));
    return result.value;
  }
  let wallet: ReturnType<typeof createWalletClient> | undefined;
  async function send(tx: { to: Address; data?: Hex; value?: bigint }) {
    if (!wallet) {
      const id = await client.getChainId();
      const chain = defineChain({
        id, name: "Vennor keeper chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [options.rpcUrl] } },
      });
      wallet = createWalletClient({ account, chain, transport: http(options.rpcUrl, { retryCount: 2, timeout: 20_000 }) });
    }
    const gas = await client.estimateGas({ account: account.address, ...tx });
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, ...tx, gas: gas * 5n / 4n });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw Error("Transaction " + hash + " reverted.");
    return hash;
  }
  return {
    account: account.address,
    domain: options.domain,
    async observe() {
      const d = await verified();
      const v = d.vaults[0];
      const pin = { blockHash: d.verifiedBlockHash, requireCanonical: true } as const;
      const [{ snapshot, spotTick }, state, phase, erc0, erc1] = await Promise.all([
        reader.observe(d, v.vault),
        readFlowState(client as PublicClient, d, v.vault, pin),
        client.readContract({ ...pin, address: v.vault, abi: strategyVaultAbi, functionName: "phase" }),
        ...d.currencies.map((token) =>
          client.readContract({ ...pin, address: token, abi: erc20Abi, functionName: "balanceOf", args: [v.vault] })
        ),
      ]);
      const f = state.flow;
      const claims = f.open ? state.claims : [0n, 0n] as const;
      return {
        now: BigInt(snapshot.market.block.timestamp),
        vault: v.vault,
        curator: v.curator,
        policyHash: v.policyHash,
        poolId: d.poolId,
        phase: (["Setup", "Active", "Closed"] as const)[phase] ?? "Closed",
        paused: state.managementPaused,
        tradingOpen: state.mark.tradingOpen,
        openedAt: BigInt(snapshot.openedAt ?? "0"),
        epoch: BigInt(snapshot.positionEpoch),
        position: { lower: snapshot.position.lower, upper: snapshot.position.upper },
        lastRebalanceAt: BigInt(snapshot.lastRebalanceAt),
        policy: {
          minRebalanceInterval: BigInt(v.policy.minRebalanceInterval),
          maxSpotDeviation: Number(v.policy.maxSpotDeviation),
          expiry: BigInt(v.policy.expiry),
          maxIdleBps: Number(v.policy.maxIdleBps),
        },
        spotTick: Number(spotTick),
        referenceTick: Number(snapshot.market.referenceTick),
        referencePriceWad: BigInt(snapshot.market.priceWad),
        remainingBudgetQuote: BigInt(snapshot.remainingBudgetQuote),
        assets: [BigInt(snapshot.assets.token0), BigInt(snapshot.assets.token1)],
        idle: [erc0! + claims[0], erc1! + claims[1]],
        flow: {
          open: f.open, sellToken0: f.sellToken0, deadline: f.deadline, sellStart: f.sellStart, priceWad: f.priceWad, id: f.id,
          remaining: f.open && state.sold !== null ? f.sellStart - state.sold : null,
        },
      };
    },
    balance: () => client.getBalance({ address: account.address }),
    lastSentAt: async () => options.explorer ? explorerLastSent(options.explorer, account.address) : undefined,
    async openFlow(intent) {
      const d = await verified();
      const signature = await account.signTypedData(flowIntentTypedData(intent, d.domain));
      const sim = await simulateSettlement(client as PublicClient, d, { mode: "flow-open", leg: { intent, signature } }, account.address);
      if (!sim.ok) {
        const e = sim.errors[0];
        throw Error("Opening the flow would fail: " + (e?.reason ?? e?.detail ?? e?.code ?? "simulation failed") + ".");
      }
      return send({ to: sim.value.to, data: sim.value.data });
    },
    async closeFlow() {
      const d = await verified();
      const vault = d.vaults[0].vault;
      await client.simulateContract({ account: account.address, address: vault, abi: strategyVaultAbi, functionName: "closeFlow" });
      return send({ to: vault, data: encodeFunctionData({ abi: strategyVaultAbi, functionName: "closeFlow" }) });
    },
    heartbeat: () => send({ to: account.address, value: 0n }),
    async signRfq(intent) {
      const d = await verified();
      const draft = {
        schema: "vennor-rfq/1" as const,
        chainId: d.chainId,
        clearinghouse: d.clearinghouse,
        deploymentBlockHash: d.blockHash,
        intent,
        intentDigest: hashIntent(intent, d.domain),
      };
      const signature = await account.signTypedData(externalRfqTypedData(draft, d));
      const rfq = parseExternalRfq({ ...draft, signature }, d);
      await verifyExternalRfq(client as PublicClient, d, rfq);
      return rfq;
    },
    async quoteSignatureProblem(rfq, quote) {
      try {
        const d = await verified();
        const parsed = parseExternalQuote(quote, rfq, d);
        await verifyExternalQuote(client as PublicClient, d, rfq, parsed);
        // An award to a solver that cannot pay leaves the request stuck until the quote expires.
        const buyToken = d.currencies[rfq.intent.sellToken0 ? 1 : 0];
        const balance = await (client as PublicClient).readContract({
          address: buyToken, abi: erc20Abi, functionName: "balanceOf", args: [parsed.solver],
        });
        if (balance < BigInt(parsed.offeredBuy)) return "the solver's balance does not cover its offered payment";
        return null;
      } catch (error) {
        return message(error);
      }
    },
    quoteDigest(quote) {
      return externalQuoteDigest(quote, { chainId: Number(options.domain.chainId), clearinghouse: options.domain.verifyingContract });
    },
    async signAward(rfq, quote) {
      const d = await verified();
      const awardSignature = await account.signTypedData(externalAwardTypedData(rfq, quote, d));
      const signature = await account.signTypedData(intentTypedData(rfq.intent, d.domain));
      const award = parseExternalAward({
        schema: "vennor-award/1",
        intentDigest: rfq.intentDigest,
        quoteDigest: externalQuoteDigest(quote, d),
        signature,
        awardSignature,
      }, rfq, quote, d);
      await verifyExternalAward(client as PublicClient, d, rfq, quote, award);
      return award;
    },
    wait: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  };
}

/** The app's solver relay. Server-to-server: no Origin header, a stable create key, x-vennor-public on create. */
export function httpRelay(base: string, fetcher: typeof fetch = fetch): KeeperRelay {
  async function call(path: string, init?: RequestInit) {
    const response = await fetcher(new URL(path, base), { ...init, signal: AbortSignal.timeout(30_000) });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, body };
  }
  const fail = (what: string, r: { status: number; body: Record<string, unknown> }) =>
    Error(what + " failed with HTTP " + r.status + (typeof r.body.error === "string" ? ": " + r.body.error : "."));
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    async publish(rfq, createKey) {
      const init = json(rfq);
      const r = await call("/api/solver-rfqs", {
        ...init,
        headers: { ...init.headers, "x-vennor-public": "1", "x-vennor-create-key": createKey },
      });
      if (r.status !== 201 || typeof r.body.id !== "string") throw fail("Publishing the solver request", r);
      return r.body.id;
    },
    async room(id) {
      const r = await call("/api/solver-rfqs/" + id);
      if (r.status !== 200 || !Array.isArray(r.body.quotes)) throw fail("Reading request " + id, r);
      return {
        quotes: r.body.quotes as ExternalQuote[],
        ...(typeof r.body.awardedTo === "string" && { awardedTo: r.body.awardedTo }),
      };
    },
    async award(id, award) {
      const r = await call("/api/solver-rfqs/" + id, json(award));
      if (r.status !== 201) throw fail("Awarding request " + id, r);
    },
  };
}
