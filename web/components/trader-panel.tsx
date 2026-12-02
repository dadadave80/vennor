"use client";
import { useEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { type JourneyProps, walletMessage } from "../lib/client";
import { amountAtoms, confirmedLP } from "../lib/lp";
import {
  approvalStep,
  submitSwapStep,
  swapContracts,
  type SwapQuote,
  tradeOutcome,
  traderQuote,
  traderState,
} from "../lib/trader";

type State = Awaited<ReturnType<typeof traderState>>;
export function TraderPanel(props: JourneyProps) {
  return (
    <Trader key={[props.account, props.deployment.chainId, props.deployment.hook].join("/")} {...props} />
  );
}
function Trader({ client, wallet, deployment, account, onTransaction }: JourneyProps) {
  const [zeroForOne, setDirection] = useState(true), [input, setInput] = useState("");
  const [state, setState] = useState<State>(), [quote, setQuote] = useState<SwapQuote>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const ctx = { client, wallet, deployment, account };
  const supported = deployment.chainId === 1301;
  const inFlight = useRef(false), mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!supported) return;
    let live = true;
    traderState({ client, wallet, deployment, account }, zeroForOne).then((next) => {
      if (live) {
        setState(next);
        setError("");
      }
    }).catch((e) => {
      if (live) {
        setState(undefined);
        setError(walletMessage(e));
      }
    });
    return () => {
      live = false;
    };
  }, [client, wallet, deployment, account, zeroForOne, supported, revision]);
  const inputIndex = zeroForOne ? 0 : 1, outIndex = zeroForOne ? 1 : 0;
  const symbols = state?.symbols ?? ["Token 0", "Token 1"];
  const step = quote && state ? approvalStep(state, quote.amountIn, quote.deadline) : null;
  const active = !!state && (state.trading || state.canOpen);
  async function act() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (!quote || !step) {
        const next = await traderQuote(
          ctx,
          zeroForOne,
          amountAtoms(input, deployment.decimals[inputIndex]),
        );
        setState(next.state);
        setQuote(next);
        return;
      }
      const hash = await submitSwapStep(ctx, quote, step, () => mounted.current);
      onTransaction(hash);
      setNotice("Transaction submitted. Waiting for confirmation…");
      const receipt = await confirmedLP(client, hash);
      const next = await traderState(ctx, zeroForOne);
      setState(next);
      if (step === "swap") {
        const result = tradeOutcome(receipt, deployment, account, zeroForOne);
        if (result.received < quote.minimum) {
          throw Error(
            "Confirmed swap receipt could not be reconciled with the reviewed minimum. Inspect its token transfers.",
          );
        }
        const bought = formatUnits(result.received, deployment.decimals[outIndex]);
        const portion = formatUnits(
          result.fills.reduce((sum, f) => sum + f.sold, 0n),
          deployment.decimals[outIndex],
        );
        setNotice(
          result.fills.length > 0
            ? `Received ${bought} ${symbols[outIndex]}. Resting vault orders supplied ${portion} ${
              symbols[outIndex]
            }.`
            : `Received ${bought} ${symbols[outIndex]} from the pool. No vault order filled on this swap.`,
        );
        setQuote(undefined);
      } else setNotice("Approval confirmed. Your wallet allowance has been refreshed.");
    } catch (e) {
      setError(walletMessage(e).split("\n")[0]);
      setQuote(undefined);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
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
                {state.trading
                  ? "Trading open"
                  : state.canOpen
                  ? "Curator consents are live. The next swap opens trading."
                  : "Trading is closed. Both vaults must be ready and each active curator must consent."}
                {" "}
                · Block {String(state.head.number)}
              </p>
            )}
            <button
              className="outline-button"
              disabled={busy}
              onClick={() => {
                setQuote(undefined);
                setRevision((n) => n + 1);
              }}
            >
              Refresh pool
            </button>
            <fieldset disabled={busy}>
              <legend>Exact input</legend>
              <label>
                Sell<select
                  value={inputIndex}
                  onChange={(e) => {
                    setState(undefined);
                    setQuote(undefined);
                    setNotice("");
                    setError("");
                    setDirection(e.target.value === "0");
                  }}
                >
                  <option value={0}>{symbols[0]}</option>
                  <option value={1}>{symbols[1]}</option>
                </select>
              </label>
              <label>
                Amount to sell<input
                  value={input}
                  placeholder="0.00"
                  inputMode="decimal"
                  onChange={(e) => {
                    setInput(e.target.value);
                    setQuote(undefined);
                    setNotice("");
                    setError("");
                  }}
                />
              </label>
              {state && (
                <p>
                  Wallet balance {formatUnits(state.balance, deployment.decimals[inputIndex])}{" "}
                  {symbols[inputIndex]}. Demo tokens have no fiat valuation.
                </p>
              )}
            </fieldset>
            {quote && (
              <div className="management-review">
                <h3>Swap review</h3>
                <dl>
                  <dt>Quoted output</dt>
                  <dd>{formatUnits(quote.output, deployment.decimals[outIndex])} {symbols[outIndex]}</dd>
                  <dt>Minimum received · 0.5% tolerance</dt>
                  <dd>{formatUnits(quote.minimum, deployment.decimals[outIndex])} {symbols[outIndex]}</dd>
                  <dt>Expires</dt>
                  <dd>{new Date(Number(quote.deadline) * 1000).toLocaleTimeString()}</dd>
                </dl>
                <details>
                  <summary>Approved contracts and limits</summary>
                  <p>
                    Permit2 <code>{swapContracts.permit2}</code>
                  </p>
                  <p>
                    Router <code>{swapContracts.router}</code>
                  </p>
                  <p>
                    Each new approval covers {formatUnits(quote.amountIn, deployment.decimals[inputIndex])}
                    {" "}
                    {symbols[inputIndex]}. The router permission expires with this quote.
                  </p>
                </details>
              </div>
            )}
            {quote && state && state.balance < quote.amountIn && (
              <p>Fund this wallet with {symbols[inputIndex]} test tokens to submit.</p>
            )}
            <button
              className="outline-button"
              disabled={busy || !active || !input || (!!quote && !!state && state.balance < quote.amountIn)}
              onClick={act}
            >
              {busy
                ? "Waiting for wallet or network…"
                : step === "token"
                ? `Approve ${symbols[inputIndex]} for Permit2`
                : step === "permit"
                ? "Authorize router for this amount"
                : step === "swap"
                ? "Confirm swap"
                : "Get swap quote"}
            </button>
          </>
        )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
