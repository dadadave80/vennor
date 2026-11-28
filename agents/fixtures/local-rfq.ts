import { createHash } from "node:crypto";
import { erc20Abi, type PublicClient } from "viem";
import { type DecisionRecord, type RFQRecord } from "@vennor/sdk";
import { hashRecord } from "../src/hash";
import { crossInputs, qualifyQuote, requestDigest } from "../src/rfq";
import type { RouteProvider } from "../src/router";
import type { QueueRoute } from "../src/queue";

const WAD = 10n ** 18n;
export function localRFQModel(spreadBps = 15n, ttlMs = 30000) {
  return {
    version: "local-team-rfq-v1",
    source: "synthetic team-operated local inventory",
    spreadBps: String(spreadBps),
    ttlMs,
    outputRounding: "floor once after applying spread",
    fees: { explicitQuote: "0", networkQuote: "0", delayQuote: "0", otherQuote: "0" },
    assumptions: "Solver sponsors gas. Local operators assign zero delay and other incremental costs.",
  };
}
export const LOCAL_RFQ_MODEL_DIGEST = hashRecord(localRFQModel());
export function localRFQProvider({ client, spreadBps = 15n, ttlMs = 30000 }: {
  client: PublicClient;
  spreadBps?: bigint;
  ttlMs?: number;
}): RouteProvider {
  if (spreadBps < 0n || spreadBps >= 10000n || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw Error("invalid-local-rfq-terms");
  }
  const model = localRFQModel(spreadBps, ttlMs), modelDigest = hashRecord(model);
  return async ({ phase, requests, block, now, solver, priceWad, signal }) => {
    signal.throwIfAborted();
    if (block.chainId !== "31337" || await client.getChainId() !== 31337) {
      throw Error("local-rfq-chain-only");
    }
    const head = await client.getBlock({ blockNumber: BigInt(block.number) });
    if (head.hash !== block.hash || String(head.timestamp) !== block.timestamp) {
      throw Error("local-rfq-block-mismatch");
    }
    const p = BigInt(priceWad), quotes: RFQRecord[] = [], routes: QueueRoute[] = [];
    if (p <= 0n) throw Error("invalid-local-reference");
    async function issue(d: DecisionRecord, peer?: DecisionRecord) {
      signal.throwIfAborted();
      const i = d.intent!, m = d.market!;
      const { matched0, matched1 } = peer
        ? crossInputs(i, peer.intent!, p)
        : { matched0: 0n, matched1: 0n };
      const sell = BigInt(i.sellAmount) - (i.sellToken0 ? matched0 : matched1);
      const buy = sell * (i.sellToken0 ? p : WAD) * (10000n - spreadBps) /
        ((i.sellToken0 ? WAD : p) * 10000n);
      const buyToken = (i.sellToken0 ? m.currency1 : m.currency0).address;
      const pin = {
        address: buyToken,
        abi: erc20Abi,
        blockHash: block.hash,
        requireCanonical: true,
      } as const;
      const [balance, allowance] = await Promise.all([
        client.readContract({ ...pin, functionName: "balanceOf", args: [solver] }),
        client.readContract({ ...pin, functionName: "allowance", args: [solver, m.clearinghouse] }),
      ]);
      const funded = allowance >= buy && balance >= buy;
      const scope = peer ? "paired-residual" : "single-full-input";
      const raw = {
        model,
        block,
        now,
        phase,
        solver,
        scope,
        priceWad,
        requestId: d.requestId,
        intentDigest: requestDigest(d),
        counterpartyIntentDigest: peer ? requestDigest(peer) : null,
        sellAmount: String(sell),
        buyAmountGross: String(buy),
        buyToken,
        balance: String(balance),
        allowance: String(allowance),
      };
      // The artifact embeds the exact source terms and funding observation for replay.
      const source = JSON.stringify(raw);
      const quote: RFQRecord = {
        schema: "vennor.rfq.v1",
        quoteId: hashRecord(raw),
        requestId: d.requestId!,
        venueId: "team-local-synthetic-solver",
        chainId: block.chainId,
        clearinghouse: m.clearinghouse,
        poolId: m.poolId,
        intentDigest: raw.intentDigest,
        counterpartyIntentDigest: raw.counterpartyIntentDigest,
        solver,
        referencePriceWad: priceWad,
        scope,
        basis: funded ? "firm" : "indicative",
        availableAt: now,
        expiresAt: new Date(Date.parse(now) + ttlMs).toISOString(),
        asOf: block,
        sellToken: (i.sellToken0 ? m.currency0 : m.currency1).address,
        buyToken,
        sellAmount: String(sell),
        buyAmountGross: String(buy),
        explicitFeeQuote: "0",
        includesNetworkCost: false,
        fundingCheck: "chain-snapshot",
        fundingCheckBlock: block,
        rawQuote: {
          pathOrUri: "data:application/json," + encodeURIComponent(source),
          sha256: createHash("sha256").update(source).digest("hex"),
        },
      };
      if (funded && !qualifyQuote(d, quote, { block, now, solver, priceWad }, peer).ok) {
        quote.basis = "indicative";
      }
      quotes.push(quote);
      return quote;
    }
    function assess(qs: RFQRecord[]) {
      routes.push({
        quoteIds: qs.map((q) => q.quoteId),
        quoteHashes: qs.map((q) => hashRecord(q)),
        blockHash: block.hash,
        modelDigest,
        availableAt: now,
        executable: qs.every((q) => q.basis === "firm"),
        legs: Object.fromEntries(
          qs.map((q) => [q.requestId, { networkQuote: "0", delayQuote: "0", otherQuote: "0" }]),
        ),
      });
    }
    const proposed = requests.filter((d) =>
      d.action === "propose-rebalance" && d.intent && d.market && d.requestId
    );
    for (const d of proposed) assess([await issue(d)]);
    if (phase === "initial") {
      for (let i = 0; i < proposed.length; i++) {
        for (const b of proposed.slice(i + 1)) {
          const a = proposed[i];
          if (
            a.intent!.sellToken0 === b.intent!.sellToken0 || a.market!.poolId !== b.market!.poolId ||
            a.market!.clearinghouse !== b.market!.clearinghouse
          ) continue;
          assess([await issue(a, b), await issue(b, a)]);
        }
      }
    }
    signal.throwIfAborted();
    return { routes, quotes };
  };
}
