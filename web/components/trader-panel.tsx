"use client";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type Address as AddressValue, formatUnits } from "viem";
import { swapContracts } from "../lib/chain";
import { type JourneyProps } from "../lib/client";
import { friendlyError } from "../lib/errors";
import { formatAmount, formatBps, formatDecimal, fullAmount } from "../lib/format";
import { tokenLabel } from "../lib/labels";
import { confirmedLP } from "../lib/lp";
import {
  approvalStep,
  parseSwapAmount,
  priceImpactBps,
  StaleQuoteError,
  submitSwapStep,
  type SwapQuote,
  tradeOutcome,
  traderQuote,
  traderState,
  swapRate,
} from "../lib/trader";
import { capabilities } from "../lib/workspace-roles";
import { Address } from "./address";
import { FaucetButton } from "./faucet-button";
import { GasNotice } from "./gas-notice";
import { usePair } from "./pair-store";
import { TxStatus } from "./tx-status";
import { useVisibleInterval } from "./use-visible-interval";

type State = Awaited<ReturnType<typeof traderState>>;
type TradeDraft = { input: string; zeroForOne: boolean };
type DraftProps = { draft: TradeDraft; onDraft: (draft: TradeDraft) => void };
type Reviewed = SwapQuote & { at: number };
type Tx = {
  phase: "wallet" | "confirming" | "refreshing" | "done" | "error";
  hash?: string;
  error?: unknown;
  success?: string;
};
type Fill = { received: bigint; fromVaults: bigint; vaults: number; out: 0 | 1 };
const cancelled = friendlyError({ code: 4001 }).message;
/** Above this price impact the review warns before the swap. */
const impactWarnBps = 100n;
const swapSteps = ["token", "permit", "swap"] as const;

function SellFields({ symbols, index, value, problem, balance, disabled, onDirection, onValue, onMax, children }: {
  symbols: readonly (string | undefined)[];
  index: 0 | 1;
  value: string;
  problem: string;
  balance?: ReactNode;
  disabled?: boolean;
  onDirection: (index: 0 | 1) => void;
  onValue: (value: string) => void;
  onMax?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <fieldset disabled={disabled}>
      <legend>Exact input</legend>
      <label htmlFor={id + "-token"}>Token to sell</label>
      <select id={id + "-token"} value={index} onChange={(e) => onDirection(e.target.value === "0" ? 0 : 1)}>
        <option value={0}>{tokenLabel(symbols, 0)}</option>
        <option value={1}>{tokenLabel(symbols, 1)}</option>
      </select>
      <div className="amount-row">
        <label htmlFor={id + "-amount"}>Amount to sell</label>
        {balance !== undefined && (
          <span className="amount-balance">
            {balance}
            {onMax && <button type="button" className="outline-button" onClick={onMax}>Max</button>}
          </span>
        )}
      </div>
      <input
        id={id + "-amount"}
        value={value}
        placeholder="0.00"
        inputMode="decimal"
        autoComplete="off"
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? id + "-problem" : undefined}
        onChange={(e) => onValue(e.target.value)}
      />
      {problem && <p id={id + "-problem"} role="alert">{problem}</p>}
      {children}
    </fieldset>
  );
}

export function TraderPanel(props: JourneyProps & DraftProps & { faucet?: AddressValue }) {
  return (
    <Trader key={[props.account, props.deployment.chainId, props.deployment.hook].join("/")} {...props} />
  );
}
function Trader({ client, wallet, deployment, account, onTransaction, faucet, draft, onDraft }: JourneyProps & DraftProps & { faucet?: AddressValue }) {
  const { zeroForOne, input } = draft;
  const [reviewDraft, setReviewDraft] = useState(true);
  const [state, setState] = useState<State>(), [quote, setQuote] = useState<Reviewed>();
  const [quoting, setQuoting] = useState(false), [tx, setTx] = useState<Tx>();
  const [readError, setReadError] = useState(""), [warning, setWarning] = useState("");
  const [revision, setRevision] = useState(0), [now, setNow] = useState(() => Date.now());
  // Set by a drip so its confirmation stays visible; the next swap folds the faucet away again.
  const [expired, setExpired] = useState(false), [funded, setFunded] = useState(false);
  const [fill, setFill] = useState<Fill>();
  const ctx = { client, wallet, deployment, account };
  const supported = deployment.chainId === 1301;
  const inFlight = useRef(false), mounted = useRef(true);
  const { snapshot } = usePair("trading");
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!supported) return;
    let live = true, retry: ReturnType<typeof setTimeout> | undefined;
    traderState({ client, wallet, deployment, account }, zeroForOne).then((next) => {
      if (live) {
        setState(next);
        setReadError("");
      }
    }).catch((e) => {
      if (!live) return;
      setReadError(friendlyError(e).message);
      // A failed read (often a rate-limited public RPC) tries again on its own a few seconds later.
      retry = setTimeout(() => {
        if (live && !inFlight.current) setRevision((n) => n + 1);
      }, 6000);
    });
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [client, wallet, deployment, account, zeroForOne, supported, revision]);
  useVisibleInterval(() => {
    if (!inFlight.current) setRevision((n) => n + 1);
  }, 30_000);
  useEffect(() => {
    if (!quote) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [quote]);

  const inputIndex = zeroForOne ? 0 : 1, outIndex = zeroForOne ? 1 : 0;
  const symbols = state?.symbols ?? snapshot?.symbols ?? [];
  const sym = (i: 0 | 1) => tokenLabel(symbols, i);
  const step = quote && state ? approvalStep(state, quote.amountIn, quote.deadline) : null;
  const canTrade = !!state && (state.trading || state.canOpen);
  const parsed = input.trim() ? parseSwapAmount(input, deployment.decimals[inputIndex]) : undefined;
  const atoms = parsed && "atoms" in parsed ? parsed.atoms : undefined;
  const insufficient = atoms !== undefined && state !== undefined && atoms > state.balance;
  useEffect(() => {
    if (!reviewDraft || !canTrade || insufficient || atoms === undefined) return;
    let live = true;
    setQuoting(true);
    traderQuote({ client, wallet, deployment, account }, zeroForOne, atoms).then((next) => {
      if (!live) return;
      setState(next.state);
      setQuote({ ...next, at: Date.now() });
    }).catch((error) => {
      if (live) setTx({ phase: "error", error });
    }).finally(() => {
      if (live) {
        setQuoting(false);
        setReviewDraft(false);
      }
    });
    return () => {
      live = false;
      setQuoting(false);
    };
  }, [reviewDraft, canTrade, insufficient, atoms, client, wallet, deployment, account, zeroForOne]);
  const problem = parsed && "problem" in parsed
    ? parsed.problem
    : insufficient
    ? "Insufficient " + sym(inputIndex) + "."
    : "";
  const remaining = quote
    ? Math.max(Number(quote.deadline - quote.state.head.timestamp) - Math.floor((now - quote.at) / 1000), 0)
    : 0;
  const impact = quote ? priceImpactBps(quote) : undefined;
  const amountOf = (atoms: bigint, i: 0 | 1) =>
    <span title={fullAmount(atoms, deployment.decimals[i]) + " " + sym(i)}>{formatAmount(atoms, deployment.decimals[i], 6)} {sym(i)}</span>;
  const busy = quoting || tx?.phase === "wallet" || tx?.phase === "confirming" || tx?.phase === "refreshing";
  const needsTokens = !!state && (state.balance === 0n || insufficient);
  useEffect(() => {
    if (quote && remaining === 0 && !inFlight.current) {
      setQuote(undefined);
      setTx(undefined);
      setWarning("");
      setExpired(true);
    }
  }, [quote, remaining]);

  function reset() {
    setReviewDraft(false);
    setQuoting(false);
    setFill(undefined);
    setQuote(undefined);
    setTx(undefined);
    setWarning("");
    setExpired(false);
  }
  async function act() {
    if (inFlight.current) return;
    inFlight.current = true;
    setTx(undefined);
    setWarning("");
    setExpired(false);
    let submitted = false;
    try {
      if (!quote || !step) {
        if (atoms === undefined) return;
        setQuoting(true);
        const next = await traderQuote(ctx, zeroForOne, atoms);
        setState(next.state);
        setQuote({ ...next, at: Date.now() });
        return;
      }
      setTx({ phase: "wallet" });
      const hash = await submitSwapStep(ctx, quote, step, () => mounted.current);
      submitted = true;
      onTransaction(hash, step === "token" ? "Approve " + sym(inputIndex) : step === "permit" ? "Authorize router" : "Swap " + sym(inputIndex) + " for " + sym(outIndex));
      setTx({ phase: "confirming", hash });
      const receipt = await confirmedLP(client, hash);
      setTx({ phase: "refreshing", hash });
      const next = await traderState(ctx, zeroForOne).catch(() => undefined);
      if (next) setState(next);
      else setRevision((n) => n + 1);
      if (step === "swap") {
        const result = tradeOutcome(receipt, deployment, account, zeroForOne);
        const fromVaults = result.fills.reduce((sum, f) => sum + f.sold, 0n);
        setFill({ received: result.received, fromVaults, vaults: result.fills.length, out: outIndex });
        setFunded(false);
        setTx({ phase: "done", hash, success: "Swap confirmed." });
        onDraft({ zeroForOne, input: "" });
        if (result.received < quote.minimum) {
          setWarning(
            "The confirmed swap paid out less than your reviewed minimum. Open the transaction and inspect its token transfers.",
          );
        }
        setQuote(undefined);
      } else {
        setTx({ phase: "done", hash, success: "Approval confirmed. Your wallet allowance has been refreshed." });
      }
    } catch (e) {
      setTx((prev) => ({ phase: "error", error: e, hash: prev?.hash }));
      const reverted = !!friendlyError(e).detail;
      if (e instanceof StaleQuoteError || reverted || (submitted && step === "swap")) setQuote(undefined);
      if (submitted) setRevision((n) => n + 1);
    } finally {
      inFlight.current = false;
      setQuoting(false);
    }
  }
  const label = quoting
    ? "Getting quote…"
    : tx?.phase === "wallet"
    ? "Confirm in your wallet…"
    : tx?.phase === "confirming"
    ? "Waiting for confirmation…"
    : tx?.phase === "refreshing"
    ? "Refreshing balances…"
    : step === "token"
    ? `Approve ${sym(inputIndex)} for Permit2`
    : step === "permit"
    ? "Authorize router for this amount"
    : step === "swap"
    ? "Confirm swap"
    : "Get swap quote";
  const blocked = quote && step
    ? !!state && state.balance < quote.amountIn
    : !canTrade || atoms === undefined || insufficient;
  return (
    <section className="panel connected-panel" aria-label="Trader">
      <h2>Trade with the pool</h2>
      <p>
        Your swap can buy inventory a curator needs to sell. The receipt shows which vault orders filled.
      </p>
      {!supported
        ? (
          <p>
            The public swap route uses the verified Unichain Sepolia router. Open the Sepolia workspace to
            trade.
          </p>
        )
        : (
          <>
            {state && (
              <p>
                {state.trading ? "Trading open" : state.canOpen ? "The first swap opens trading." : "Trading closed"} · Block {String(state.head.number)}
              </p>
            )}
            <button
              type="button"
              className="outline-button"
              disabled={busy}
              onClick={() => {
                reset();
                setRevision((n) => n + 1);
              }}
            >
              Refresh pool
            </button>
            <SellFields
              symbols={symbols}
              index={inputIndex}
              value={input}
              problem={problem}
              disabled={busy}
              balance={state
                ? "Balance " + formatAmount(state.balance, deployment.decimals[inputIndex]) + " " + sym(inputIndex)
                : "Balance …"}
              onMax={state && state.balance > 0n && !busy
                ? () => {
                  reset();
                  onDraft({ zeroForOne, input: formatUnits(state.balance, deployment.decimals[inputIndex]) });
                }
                : undefined}
              onDirection={(i) => {
                if (busy) return;
                reset();
                setState(undefined);
                onDraft({ zeroForOne: i === 0, input: "" });
              }}
              onValue={(value) => {
                if (busy) return;
                reset();
                onDraft({ zeroForOne, input: value });
              }}
            >
              {state && (
                state.liquidity > 0n
                  ? (
                    <details>
                      <summary>Liquidity in range ✓</summary>
                      <p>The pool can trade at the current price. The quote shows the price impact of your amount. Raw Uniswap v4 liquidity: {fullAmount(state.liquidity, 0)}.</p>
                    </details>
                  )
                  : <p>No liquidity in range right now.</p>
              )}
              <p><span className="test-token-badge">Test tokens · no market price</span></p>
            </SellFields>
            {quote && (
              <div className="management-review">
                <h3>Swap review</h3>
                <dl className="review-grid">
                  <dt>You sell</dt>
                  <dd>{amountOf(quote.amountIn, inputIndex)}</dd>
                  <dt>Quoted output</dt>
                  <dd>{amountOf(quote.output, outIndex)}</dd>
                  <dt>Rate</dt>
                  <dd>1 {sym(inputIndex)} = {formatAmount(swapRate(quote.amountIn, quote.output, deployment.decimals[inputIndex]), deployment.decimals[outIndex], 6)} {sym(outIndex)}</dd>
                  <dt>Price impact</dt>
                  <dd>{impact === undefined ? "Not available" : impact === 0n ? "Under 0.01%" : formatBps(impact)}</dd>
                  <dt>Minimum received · 0.5% tolerance</dt>
                  <dd>{amountOf(quote.minimum, outIndex)}</dd>
                  <dt>Quote expires</dt>
                  <dd>
                    in {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}
                  </dd>
                </dl>
                {impact !== undefined && impact >= impactWarnBps && (
                  <p className="inline-warning" role="alert">
                    The quoted rate is {formatBps(impact)} below the rate for a sale one thousandth this size.
                  </p>
                )}
                <details>
                  <summary>Approved contracts and limits</summary>
                  <p>
                    <Address value={swapContracts.permit2} label="Permit2" source />
                  </p>
                  <p>
                    <Address value={swapContracts.router} label="Router" source />
                  </p>
                  <p>
                    Each new approval covers {fullAmount(quote.amountIn, deployment.decimals[inputIndex])}{" "}
                    {sym(inputIndex)}. The router permission expires with this quote.
                  </p>
                </details>
              </div>
            )}
            {quote && step && (
              <ol className="step-list" aria-label="Swap steps">
                {swapSteps.map((s, i) => {
                  const done = swapSteps.indexOf(step) > i, current = s === step;
                  return <li key={s} data-done={done || undefined} aria-current={current ? "step" : undefined}>
                    <span aria-hidden="true">{done ? "✓" : i + 1}</span>
                    {s === "token" ? "Approve " + sym(inputIndex) : s === "permit" ? "Authorize router" : "Swap"}
                    {done && <span className="sr-only"> (done)</span>}
                  </li>;
                })}
              </ol>
            )}
            <button type="button" className="primary-button" disabled={busy || blocked} onClick={act}>
              {quote && step ? `Step ${swapSteps.indexOf(step) + 1} of 3 · ${label}` : label}
            </button>
            {expired && <p role="status">The quote expired. Get a new quote to continue.</p>}
            {tx && <TxStatus {...tx} gas={{ account, client }} />}
            {fill && (
              <dl className="review-grid fill-receipt" aria-label="Swap receipt">
                <dt>You received</dt>
                <dd>{amountOf(fill.received, fill.out)}</dd>
                <dt>From resting vault orders</dt>
                <dd>{fill.vaults > 0 ? <>{amountOf(fill.fromVaults, fill.out)} · {fill.vaults === 1 ? "1 vault" : fill.vaults + " vaults"}</> : "None on this swap"}</dd>
                <dt>From the pool</dt>
                <dd>{amountOf(fill.received > fill.fromVaults ? fill.received - fill.fromVaults : 0n, fill.out)}</dd>
              </dl>
            )}
            {warning && <p role="status">{warning}</p>}
            {readError && <p role="alert">{readError} Use Refresh pool to try again.</p>}
            {faucet && (
              <details open={needsTokens || funded}>
                <summary>Need test tokens?</summary>
                <FaucetButton
                  deployment={{ faucet, currencies: deployment.currencies, decimals: deployment.decimals }}
                  account={account}
                  client={client}
                  wallet={wallet}
                  primary={needsTokens}
                  onTransaction={onTransaction}
                  onFunded={() => { setFunded(true); setRevision((n) => n + 1); }}
                />
              </details>
            )}
            {!(faucet && needsTokens) && <GasNotice account={account} client={client} />}
          </>
        )}
    </section>
  );
}

type Preview = { amountOut: string; symbolOut: string; blockNumber: string } | { error: string };

/** The wallet-free trader view: a server quote with the connect action as the way forward. */
export function TraderPreview({ action, decimals, draft, onDraft }: DraftProps & { action: ReactNode; decimals: readonly [number, number] }) {
  const { zeroForOne, input } = draft;
  const [preview, setPreview] = useState<Preview>(), [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { snapshot } = usePair("trading");
  const { trader } = capabilities(snapshot, { pair: "trading", hasFaucet: false, hasCohort: false, hasKeeper: false, includeOpeningSwap: true });
  const index = zeroForOne ? 0 : 1;
  const parsed = input.trim() ? parseSwapAmount(input, decimals[zeroForOne ? 0 : 1]) : undefined;
  const problem = parsed && "problem" in parsed ? parsed.problem : "";
  const text = parsed && "atoms" in parsed ? input.trim() : "";
  const gated = !!snapshot && !trader.actionable;
  useEffect(() => {
    if (!text || gated) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const response = await fetch(
          `/api/quote-preview?sell=${index}&amount=${encodeURIComponent(text)}`,
          { signal: controller.signal },
        );
        const body = await response.json();
        if (!controller.signal.aborted) setPreview(body);
      } catch {
        if (!controller.signal.aborted) setPreview({ error: "The preview is unavailable. Try again in a moment." });
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setLoading(false);
    };
  }, [text, index, gated, refresh]);
  const shown = problem || !text ? undefined : preview;
  return (
    <section className="panel connected-panel" aria-label="Trader">
      <h2>Trade with the pool</h2>
      <p>
        Your swap can buy inventory a curator needs to sell. The receipt shows which vault orders filled.
      </p>
      <SellFields
        symbols={snapshot?.symbols ?? []}
        index={index}
        value={input}
        problem={problem}
        onDirection={(i) => {
          setPreview(undefined);
          onDraft({ zeroForOne: i === 0, input: "" });
        }}
        onValue={(value) => {
          setPreview(undefined);
          onDraft({ zeroForOne, input: value });
        }}
      >
        <p>Demo tokens have no fiat valuation.</p>
      </SellFields>
      {gated
        ? (
          <p role="status">
            {trader.reason} <Link href={trader.watch.href} prefetch={false}>{trader.watch.label} →</Link>
          </p>
        )
        : loading
        ? <p role="status">Getting a preview…</p>
        : shown && <>
          <p role="status">{"error" in shown ? shown.error : <>
            This simulated swap returns <span title={shown.amountOut + " " + shown.symbolOut}>{formatDecimal(shown.amountOut.replaceAll(",", ""), 6)} {shown.symbolOut}</span> at block {shown.blockNumber}. Connect to review a fresh quote.
          </>}</p>
          <button type="button" onClick={() => setRefresh(n => n + 1)}>{"error" in shown ? "Retry quote" : "Refresh quote"}</button>
        </>}
      {action}
    </section>
  );
}
