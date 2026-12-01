import { erc20Abi, type Hex, isHex, type PublicClient } from "viem";
import {
  type Address,
  type BlockRef,
  type DecisionRecord,
  type Hash,
  hashFlowIntent,
  hashIntent,
  type Intent,
  isAddress,
  isUint,
  pairClearinghouseAbi,
  type RFQRecord,
  type SettlementCall,
  type SettlementSimulation,
  simulateSettlement,
  strategyVaultAbi,
  type UTC,
  validateDecisionRecord,
  validateRFQRecords,
  type VerifiedDeployment,
  verifyDeployment,
} from "@vennor/sdk";
import { hashRecord } from "./hash";
import { VaultReader, verifyCuratorSignature } from "./chain";
import {
  chooseExecution,
  chooseStandalone,
  type ExecutionChoice,
  explainExecution,
  explainStandalone,
  type QueuePolicy,
} from "./queue";
import { qualifyQuote } from "./rfq";
import type { PrimaryType } from "./signer";

/** `primaryType` names what `signature` signs; settlement takes only `Intent` signatures (default). */
export type SignedRequest = { decision: DecisionRecord; signature: Hex; primaryType?: PrimaryType };
export type RouteConfiguration = Pick<QueuePolicy, "rules" | "configHash"> & {
  decisionHashes: Record<string, Hash>;
};
export type RouteOptions = { now?: () => UTC; timeoutMs?: number; signal?: AbortSignal };
type QuoteBundle = { quotes: RFQRecord[]; routes: QueuePolicy["routes"] };
export type RouteProvider = (
  input: {
    phase: "initial" | "fresh-single";
    requests: DecisionRecord[];
    block: BlockRef;
    now: UTC;
    solver: Address;
    priceWad: string;
    signal: AbortSignal;
  },
) => Promise<QuoteBundle>;
export type RouteResult =
  & (
    | {
      kind: "ready";
      mode: "paired" | "single";
      requestIds: string[];
      quoteIds: string[];
      simulation: Extract<SettlementSimulation, { ok: true }>["value"];
    }
    | Extract<ExecutionChoice, { kind: "wait" | "reject" }>
  )
  & { reasons?: string[] };
type Selected = Extract<ExecutionChoice, { kind: "paired" | "single" }>;
const reject = (reasonCode: string) => ({ kind: "reject" as const, reasonCode });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const nonceAt = (client: PublicClient, d: VerifiedDeployment, intent: Intent, blockHash: Hex) =>
  client.readContract({
    address: d.clearinghouse,
    abi: pairClearinghouseAbi,
    functionName: "nonceUsed",
    args: [intent.vault, BigInt(intent.nonce)],
    blockHash,
    requireCanonical: true,
  });

/** The same bitmap covers cancellation, paired and single fills. The consumed bit alone does not identify its cause. */
export async function reconcileNonce(
  client: PublicClient,
  d: VerifiedDeployment,
  intent: Intent,
): Promise<{ status: "available" | "consumed"; block: BlockRef }> {
  const vault = d.vaults.find((v) => same(v.vault, intent.vault));
  if (
    !vault || !same(vault.policyHash, intent.policyHash) || !same(d.poolId, intent.poolId) ||
    await client.getChainId() !== d.chainId
  ) throw Error("nonce-scope-mismatch");
  const head = await client.getBlock({ blockTag: "latest" });
  const used = await nonceAt(client, d, intent, head.hash);
  return {
    status: used ? "consumed" : "available",
    block: {
      chainId: String(d.chainId),
      hash: head.hash,
      number: String(head.number),
      timestamp: String(head.timestamp),
    },
  };
}

/**
 * Settlement state of one signed request at the verified block. A spent nonce is resumable only while this
 * intent's own flow is open (its FlowIntent digest is the flow id); a resume, like a fresh settlement, needs the
 * curator's signature over the plain Intent digest (spec 3.3). Another intent's open flow blocks the vault.
 */
export async function admitRequest(
  client: PublicClient,
  d: VerifiedDeployment,
  intent: Intent,
  signature: Hex,
  block: BlockRef,
): Promise<{ nonceUsed: boolean; flowOpen: boolean; flowForeign: boolean } | { reject: string }> {
  const identity = d.vaults.find((v) => same(intent.vault, v.vault));
  if (!identity) return { reject: "request-deployment-mismatch" };
  const [used, flow] = await Promise.all([
    nonceAt(client, d, intent, d.verifiedBlockHash),
    client.readContract({
      address: identity.vault,
      abi: strategyVaultAbi,
      functionName: "flow",
      blockHash: d.verifiedBlockHash,
      requireCanonical: true,
    }),
  ]);
  const [open, , , , , id] = flow;
  const flowOpen = used && open && same(id, hashFlowIntent(intent, d.domain));
  if (
    (!used || flowOpen) &&
    !await verifyCuratorSignature(client, d.clearinghouse, identity.curator, hashIntent(intent, d.domain), signature, block)
  ) return { reject: "invalid-request-signature" };
  return { nonceUsed: used, flowOpen, flowForeign: open && !flowOpen };
}

function settlement(
  choice: Selected,
  signed: SignedRequest[],
  quotes: RFQRecord[],
  context: Parameters<typeof qualifyQuote>[2],
  d: VerifiedDeployment,
): SettlementCall {
  const legs = choice.requestIds.map((id) => {
    const entry = signed.find((s) => s.decision.requestId === id);
    const quote = quotes.find((q) => choice.quoteIds.includes(q.quoteId) && q.requestId === id);
    if (!entry?.decision.intent || !quote || !same(quote.solver ?? "", context.solver)) {
      throw Error("selection-binding");
    }
    const peer = choice.kind === "paired"
      ? signed.find((s) => s.decision.requestId === choice.requestIds.find((other) => other !== id))?.decision
      : undefined;
    const qualified = qualifyQuote(entry.decision, quote, context, peer);
    if (!qualified.ok) throw Error(qualified.reasonCode);
    return { leg: { intent: entry.decision.intent, signature: entry.signature }, fill: qualified.value };
  });
  if (choice.kind === "single") {
    const [{ leg, fill }] = legs;
    return { mode: "single", leg, plan: { residualBuy: fill.residualBuy, feeQuote: fill.feeQuote } };
  }
  // Queue priority is independent of the vault order the clearinghouse requires.
  const [a, b] = same(legs[0].leg.intent.vault, d.vaults[0].vault) ? legs : [legs[1], legs[0]];
  return {
    mode: "paired",
    a: a.leg,
    b: b.leg,
    plan: {
      enableCross: true,
      residualBuyA: a.fill.residualBuy,
      residualBuyB: b.fill.residualBuy,
      feeAQuote: a.fill.feeQuote,
      feeBQuote: b.fill.feeQuote,
    },
  };
}

/** One bounded routing turn. A ready result is a private simulated call packet; this function does not broadcast. */
export async function routeOnce(
  client: PublicClient,
  manifest: unknown,
  signed: SignedRequest[],
  solver: Address,
  configuration: RouteConfiguration,
  provider: RouteProvider,
  options: RouteOptions = {},
): Promise<RouteResult> {
  const timeout = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    return reject("invalid-routing-timeout");
  }
  const now = options.now ?? (() => new Date().toISOString());
  const deadline = AbortSignal.timeout(timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const interrupted = () => reject(options.signal?.aborted ? "route-aborted" : "route-timeout");
  if (signal.aborted) return interrupted();
  let abort: () => void = () => {};
  const stop = new Promise<RouteResult>((resolve) => {
    abort = () => resolve(interrupted());
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const records = structuredClone(signed),
      config = structuredClone(configuration),
      selectedManifest = structuredClone(manifest);
    if (records.length < 1 || records.length > 2 || !isAddress(solver) || BigInt(solver) === 0n) {
      return reject("invalid-routing-input");
    }
    for (const { decision, signature, primaryType } of records) {
      if (primaryType !== undefined && primaryType !== "Intent") return reject("flow-intent-not-settleable");
      if (
        !validateDecisionRecord(decision).ok || decision.action !== "propose-rebalance" || !decision.intent ||
        !decision.requestId ||
        !isHex(signature, { strict: true }) || signature.length % 2 !== 0
      ) return reject("invalid-signed-request");
      if (config.decisionHashes?.[decision.requestId] !== hashRecord(decision)) {
        return reject("untrusted-decision-record");
      }
    }
    if (new Set(records.map((r) => r.decision.requestId)).size !== records.length) {
      return reject("duplicate-request-id");
    }
    const run = async (): Promise<RouteResult> => {
      // Retry one changed head. A consistently moving head requires a fresh turn and fresh RFQs.
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted();
        const checked = await verifyDeployment(client, selectedManifest);
        if (!checked.ok) return reject("unverified-deployment");
        const d = checked.value;
        const result = await atHead(
          client,
          d,
          selectedManifest,
          records,
          solver,
          config,
          provider,
          now,
          signal,
        );
        if (result.kind === "ready") return result; // Already rechecked head and expiry after simulation.
        if (same((await client.getBlock({ blockTag: "latest" })).hash, d.verifiedBlockHash)) return result;
      }
      return reject("routing-head-changed");
    };
    return await Promise.race([run(), stop]);
  } catch {
    return signal.aborted ? interrupted() : reject("routing-read-failed");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function atHead(
  client: PublicClient,
  d: VerifiedDeployment,
  manifest: unknown,
  signed: SignedRequest[],
  solver: Address,
  config: RouteConfiguration,
  provider: RouteProvider,
  now: () => UTC,
  signal: AbortSignal,
): Promise<RouteResult> {
  const canonicalBlocks = new Map<string, Promise<BlockRef>>();
  async function canonical(ref: BlockRef) {
    if (ref.chainId !== String(d.chainId) || BigInt(ref.number) > d.blockNumber) return false;
    let header = canonicalBlocks.get(ref.number);
    if (!header) {
      header = client.getBlock({ blockNumber: BigInt(ref.number) }).then((b) => ({
        chainId: String(d.chainId),
        number: String(b.number),
        hash: b.hash,
        timestamp: String(b.timestamp),
      }));
      canonicalBlocks.set(ref.number, header);
    }
    const actual = await header;
    return same(actual.hash, ref.hash) && actual.timestamp === ref.timestamp;
  }
  const states: QueuePolicy["states"] = {};
  for (const { decision, signature } of signed) {
    const intent = decision.intent!,
      id = decision.requestId!,
      identity = d.vaults.find((v) => same(intent.vault, v.vault));
    if (
      !identity || !same(d.poolId, intent.poolId) || !same(identity.policyHash, intent.policyHash) ||
      decision.market?.block.chainId !== String(d.chainId) ||
      !same(decision.market.clearinghouse, d.clearinghouse)
    ) return reject("request-deployment-mismatch");
    if (!await canonical(decision.cutoff) || !await canonical(decision.market.block)) {
      return reject("orphaned-decision-cutoff");
    }
    const reader = new VaultReader(client, manifest, {
      input: decision.evidence.input,
      execution: decision.evidence.execution,
    });
    const { snapshot } = await reader.observe(d, intent.vault);
    const state = await admitRequest(client, d, intent, signature, snapshot.market.block);
    if ("reject" in state) return reject(state.reject);
    states[id] = { snapshot, ...state };
  }
  const ids = signed.map((r) => r.decision.requestId!);
  const requests = signed.map((r) => r.decision);
  const { block, priceWad } = states[ids[0]].snapshot.market;
  if (ids.every((id) => states[id].nonceUsed && !states[id].flowOpen)) return reject("nonce-consumed");
  const funding = await Promise.all(d.currencies.map(async (token) => {
    const scope = {
      address: token,
      abi: erc20Abi,
      blockHash: d.verifiedBlockHash,
      requireCanonical: true,
    } as const;
    const [balance, allowance] = await Promise.all([
      client.readContract({ ...scope, functionName: "balanceOf", args: [solver] }),
      client.readContract({ ...scope, functionName: "allowance", args: [solver, d.clearinghouse] }),
    ]);
    return balance < allowance ? balance : allowance;
  }));
  async function collect(
    phase: "initial" | "fresh-single",
    candidates: DecisionRecord[],
  ): Promise<QuoteBundle> {
    signal.throwIfAborted();
    const requestedAt = now();
    const output = structuredClone(
      await provider({
        phase,
        requests: structuredClone(candidates),
        block: { ...block },
        now: requestedAt,
        priceWad,
        solver,
        signal,
      }),
    );
    signal.throwIfAborted();
    if (!validateRFQRecords(output.quotes).ok || !Array.isArray(output.routes)) {
      throw Error("invalid-provider-response");
    }
    const canonicalQuotes = await Promise.all(
      output.quotes.map(async (q) =>
        await canonical(q.asOf) && (!q.fundingCheckBlock || await canonical(q.fundingCheckBlock))
      ),
    );
    const quotes = output.quotes.filter((q, i) =>
      canonicalQuotes[i] && (
        q.scope === "operator-alternative" ||
        (same(q.solver ?? "", solver) && (phase === "initial" || q.availableAt >= requestedAt))
      )
    );
    const byId = new Map(quotes.map((q) => [q.quoteId, q]));
    const routes = output.routes.map((route) => {
      const needed = [0n, 0n];
      let available = route.executable;
      for (const id of route.quoteIds) {
        const q = byId.get(id);
        if (!q) {
          available = false;
          break;
        }
        if (q.scope === "operator-alternative") continue;
        const currency = d.currencies.findIndex((c) => same(c, q.buyToken));
        if (currency < 0 || !isUint(q.buyAmountGross)) {
          available = false;
          break;
        }
        needed[currency] += BigInt(q.buyAmountGross);
      }
      return { ...route, executable: available && needed.every((n, i) => n <= funding[i]) };
    });
    return { quotes, routes };
  }

  const current = (bundle: QuoteBundle): QueuePolicy => ({ ...config, states, block, routes: bundle.routes });
  async function simulate(choice: Selected, bundle: QuoteBundle, standalone: boolean): Promise<RouteResult> {
    signal.throwIfAborted();
    let call: SettlementCall;
    try {
      call = settlement(choice, signed, bundle.quotes, { now: now(), block, solver, priceWad }, d);
    } catch {
      return reject("route-no-longer-qualified");
    }
    const result = await simulateSettlement(client, d, call, solver);
    if (!result.ok) {
      const error = result.errors[0];
      return reject(
        error?.code === "simulation-reverted" && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.detail ?? "")
          ? error.detail!
          : error?.code ?? "route-simulation-failed",
      );
    }
    if (!same((await client.getBlock({ blockTag: "latest" })).hash, d.verifiedBlockHash)) {
      return reject("routing-head-changed");
    }
    signal.throwIfAborted();
    const selected = standalone
      ? chooseStandalone(
        requests.find((r) => r.requestId === choice.requestIds[0])!,
        bundle.quotes,
        now(),
        current(bundle),
      )
      : chooseExecution(requests, bundle.quotes, now(), current(bundle));
    if (
      selected.kind !== choice.kind || selected.quoteIds.length !== choice.quoteIds.length ||
      selected.quoteIds.some((v, i) => v !== choice.quoteIds[i])
    ) {
      return reject("route-no-longer-qualified");
    }
    return {
      kind: "ready",
      mode: choice.kind,
      requestIds: choice.requestIds,
      quoteIds: choice.quoteIds,
      simulation: result.value,
    };
  }

  const initial = await collect("initial", requests);
  const { choice, reasons, fallbackRequestId } = explainExecution(
    requests,
    initial.quotes,
    now(),
    current(initial),
  );
  if (choice.kind === "wait") return { ...choice, reasons };
  if (choice.kind === "paired") {
    const paired = await simulate(choice, initial, false);
    if (
      paired.kind === "ready" || (paired.kind === "reject" && paired.reasonCode === "routing-head-changed")
    ) return { ...paired, reasons };
    reasons.push("pair-simulation-failed", paired.kind === "reject" ? paired.reasonCode : "pair-unavailable");
  }
  if (choice.kind === "reject" && !fallbackRequestId) return { ...choice, reasons };
  const id = choice.kind === "reject" ? fallbackRequestId! : choice.requestIds[0];
  const request = requests.find((r) => r.requestId === id)!;
  const fresh = await collect("fresh-single", [request]);
  reasons.push("fresh-single-rfq");
  const past = initial.quotes.filter((q) =>
    q.scope === "operator-alternative" && q.requestId === id && q.expiresAt > now()
  );
  for (const q of past) {
    const repeated = fresh.quotes.find((item) => item.quoteId === q.quoteId);
    if (repeated && hashRecord(repeated) !== hashRecord(q)) {
      return { ...reject("changed-quote-identity"), reasons };
    }
    if (!repeated) fresh.quotes.push(q);
    const route = initial.routes.find((r) => r.quoteIds.length === 1 && r.quoteIds[0] === q.quoteId);
    if (route && !fresh.routes.some((r) => r.quoteIds.length === 1 && r.quoteIds[0] === q.quoteId)) {
      fresh.routes.push(route);
    }
  }
  // An old standalone quote is a comparison, never proof a new RFQ was obtained.
  const stale = new Set(
    initial.quotes.filter((q) => q.scope === "single-full-input").map((q) => q.quoteId),
  );
  fresh.quotes = fresh.quotes.filter((q) => q.scope !== "single-full-input" || !stale.has(q.quoteId));
  const checked = explainStandalone(request, fresh.quotes, now(), current(fresh));
  for (const reason of checked.reasons) if (!reasons.includes(reason)) reasons.push(reason);
  if (checked.choice.kind !== "single") {
    return {
      ...reject(checked.choice.kind === "reject" ? checked.choice.reasonCode : "no-qualified-standalone"),
      reasons,
    };
  }
  return { ...await simulate(checked.choice, fresh, true), reasons };
}
