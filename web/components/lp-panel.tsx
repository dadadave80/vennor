"use client";
import { useEffect, useRef, useState } from "react";
import { formatUnits, getAbiItem } from "viem";
import { pairClearinghouseAbi } from "@vennor/sdk";
import { type JourneyProps, walletMessage } from "../lib/client";
import { recentWindows } from "../lib/block-windows";
import {
  amountAtoms,
  type Amounts,
  confirmedLP,
  type LPAction,
  type LPSnapshot,
  previewExit,
  readLP,
  recentCollectedFees,
  sendLP,
  subscriptionBasket,
} from "../lib/lp";

export function LPPanel(props: JourneyProps) {
  return (
    <LPView
      key={[props.account, props.vault, props.deployment.chainId, props.deployment.buildId].join("/")}
      {...props}
    />
  );
}
function LPView({ client, wallet, account, deployment, vault, onTransaction }: JourneyProps) {
  const [snapshot, setSnapshot] = useState<LPSnapshot | null>(null),
    [error, setError] = useState(""),
    [status, setStatus] = useState("");
  const [reload, setReload] = useState(0),
    [amount, setAmount] = useState(""),
    [shareAmount, setShareAmount] = useState("");
  const [busy, setBusy] = useState(false),
    [output, setOutput] = useState<Amounts | null>(null),
    [previewError, setPreviewError] = useState("");
  const [updates, setUpdates] = useState<string[] | null>(null);
  const [collected, setCollected] = useState<Amounts | null>(null);
  const live = useRef(true), inFlight = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setSnapshot(null);
    setError("");
    setUpdates(null);
    setCollected(null);
    readLP({ client, account, deployment, vault }).then(async (s) => {
      if (!active) return;
      setSnapshot(s);
      recentCollectedFees({ client, account, deployment, vault }, s.block).then((f) => {
        if (active) setCollected(f);
      }).catch(() => {});
      try {
        const logs = (await Promise.all(recentWindows(s.block.number).map(range => client.getLogs({
          address: deployment.clearinghouse,
          event: getAbiItem({ abi: pairClearinghouseAbi, name: "VaultSettled" }),
          args: { vault },
          ...range,
        })))).flat();
        if ((await client.getBlock({ blockNumber: s.block.number })).hash !== s.block.hash) return;
        if (active) setUpdates(logs.slice(-3).reverse().map((l) => l.transactionHash));
      } catch {
        if (active) setUpdates(null);
      }
    }).catch((e) => {
      if (active) setError(walletMessage(e));
    });
    return () => {
      active = false;
    };
  }, [client, account, deployment, vault, reload]);
  const s = snapshot;
  const label = (n: number) => {
    const symbol = s?.tokens[n].symbol;
    return symbol && symbol !== s?.tokens[1 - n].symbol
      ? symbol
      : "Token " + n + (symbol ? " (" + symbol + ")" : "");
  };
  const display = (v: bigint, n: number) => formatUnits(v, deployment.decimals[n]) + " " + label(n);
  let basket: ReturnType<typeof subscriptionBasket> | undefined, entryError = "";
  if (s && amount) {
    try {
      basket = subscriptionBasket(amountAtoms(amount, deployment.decimals[0]), s.assets, s.supply);
    } catch (e) {
      entryError = walletMessage(e);
    }
  }
  let shares = 0n, shareError = "";
  if (s && shareAmount) {
    try {
      shares = amountAtoms(shareAmount, 18);
      if (shares > s.shares) throw Error("Share amount exceeds your balance.");
    } catch (e) {
      shareError = walletMessage(e);
    }
  }
  const [quoteKey, setQuoteKey] = useState("");
  const key = String(shares) + "/" + s?.block.hash;
  useEffect(() => {
    let active = true;
    setOutput(null);
    setPreviewError("");
    setQuoteKey("");
    if (s && !shareError && shares > 0n) {
      previewExit({ client, account, deployment, vault }, shares, s.block.hash).then((values) => {
        if (active) {
          setOutput(values);
          setQuoteKey(key);
        }
      }).catch((e) => {
        if (active) {
          setPreviewError(walletMessage(e));
        }
      });
    }
    return () => {
      active = false;
    };
  }, [s, shares, shareError, key, client, account, deployment, vault]);
  async function act(action: LPAction) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setStatus("Review the transaction in your wallet.");
    try {
      const hash = await sendLP(
        { client, wallet, account, deployment, vault },
        action,
        () => live.current,
      );
      if (live.current) setStatus("Checking your transaction…");
      onTransaction(hash);
      await confirmedLP(client, hash);
      const refreshed = await readLP({ client, account, deployment, vault });
      if (live.current) {
        setSnapshot(refreshed);
        setStatus("Transaction confirmed.");
        setReload((v) => v + 1);
      }
    } catch (e) {
      if (live.current) {
        setError(walletMessage(e));
        setStatus("");
      }
    } finally {
      inFlight.current = false;
      if (live.current) setBusy(false);
    }
  }
  const date = (t: string) => new Date(Number(BigInt(t)) * 1000).toLocaleString();
  return (
    <section className="journey-panel lp-panel" aria-label="Liquidity provider">
      <header>
        <h2>Your vault position</h2>
        <button type="button" onClick={() => setReload((v) => v + 1)} disabled={busy}>Refresh</button>
      </header>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {!s && !error && <p>Loading vault state…</p>}
      {s && (
        <>
          <p>
            {s.closed
              ? "This cohort is closed."
              : s.setup
              ? (s.supply === 0n
                ? "Cohort getting ready."
                : s.depositsClosed
                ? "Deposits closed."
                : "Open for subscription.")
              : "Active position."} Verified at block {String(s.block.number)}.
          </p>
          {s.paused && <p>Management paused. You can still withdraw in kind.</p>}
          {s.expired && <p>The mandate has expired. You can still withdraw in kind.</p>}
          {s.stale && <p>The reference price is stale or unavailable. You can still withdraw in kind.</p>}
          <dl>
            <dt>Vault assets</dt>
            <dd>{display(s.assets[0], 0)} · {display(s.assets[1], 1)}</dd>
            <dt>Fiat value</dt>
            <dd>Unavailable for these test tokens</dd>
            <dt>Idle assets</dt>
            <dd>{display(s.tokens[0].idle, 0)} · {display(s.tokens[1].idle, 1)}</dd>
            <dt>Fees collected in the last 2,000 blocks</dt>
            <dd>
              {collected ? display(collected[0], 0) + " · " + display(collected[1], 1) : "Unavailable"}
            </dd>
            <dt>Uncollected position fees</dt>
            <dd>{s.fees ? display(s.fees[0], 0) + " · " + display(s.fees[1], 1) : "Unavailable"}</dd>
            <dt>Remaining rebalance budget</dt>
            <dd>{display(s.budget, 1)}</dd>
            <dt>Your shares</dt>
            <dd>{formatUnits(s.shares, 18)}</dd>
            {s.supply > 0n && (
              <>
                <dt>Your proportional entitlement</dt>
                <dd>
                  {display(s.assets[0] * s.shares / s.supply, 0)} ·{" "}
                  {display(s.assets[1] * s.shares / s.supply, 1)}
                </dd>
              </>
            )}
            {s.position.liquidity > 0n && (
              <>
                <dt>Position range (ticks)</dt>
                <dd>{s.position.lower} to {s.position.upper}</dd>
              </>
            )}
          </dl>
          <details>
            <summary>Fixed mandate and assets</summary>
            <p>
              Curator <code>{s.identity.curator}</code>
            </p>
            {s.tokens.map((t, n) => (
              <p key={t.address}>
                {label(n)} · <code>{t.address}</code>
              </p>
            ))}
            <p>
              Deposits close {date(s.identity.policy.depositClose)}. Management expires{" "}
              {date(s.identity.policy.expiry)}.
            </p>
            <p>
              The curator can change the range and trade within these fixed limits. The budget caps rebalance
              execution costs. Your position remains exposed to market movements.
            </p>
            <dl>
              {Object.entries(s.identity.policy).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{String(v)}</dd>
                </div>
              ))}
            </dl>
          </details>
          <details>
            <summary>Recent completed updates</summary>
            {updates === null
              ? <p>Update history unavailable.</p>
              : updates.length
              ? updates.map((hash) => (
                <p key={hash}>
                  <code>{hash}</code>
                </p>
              ))
              : <p>No completed updates in the last 2,000 blocks.</p>}
            <p>
              Collected fees are included in vault assets. Lifetime collected fees are unavailable from the
              current position alone.
            </p>
          </details>
          {s.setup && !s.depositsClosed && s.supply > 0n && (
            <fieldset disabled={busy}>
              <legend>Subscribe to this cohort</legend>
              <label>
                Maximum {label(0)}{" "}
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              {entryError && <p role="alert">{entryError}</p>}
              {basket && (
                <>
                  <p>
                    Basket payment {display(basket.max0, 0)} and {display(basket.max1, 1)}. Minimum shares
                    {" "}
                    {formatUnits(basket.minShares, 18)}.
                  </p>
                  {([0, 1] as const).map((n) => {
                    const cap = n === 0 ? basket.max0 : basket.max1;
                    return (
                      <button
                        key={n}
                        disabled={s.tokens[n].allowance >= cap || s.tokens[n].balance < cap}
                        onClick={() => act({ kind: "approve", index: n, basket })}
                      >
                        {s.tokens[n].balance < cap
                          ? "Insufficient " + label(n)
                          : s.tokens[n].allowance >= cap
                          ? label(n) + " approved"
                          : "Approve " + label(n)}
                      </button>
                    );
                  })}
                  <button
                    disabled={s.tokens.some((t, n) =>
                      t.allowance < (n === 0 ? basket.max0 : basket.max1) ||
                      t.balance < (n === 0 ? basket.max0 : basket.max1)
                    )}
                    onClick={() => act({ kind: "subscribe", basket })}
                  >
                    Subscribe
                  </button>
                </>
              )}
            </fieldset>
          )}
          {s.setup && s.depositsClosed && (
            <div>
              <p>{s.activationBlocker ?? "Ready to start"}</p>
              <button disabled={busy || !!s.activationBlocker} onClick={() => act({ kind: "activate" })}>
                Activate cohort
              </button>
            </div>
          )}
          {!s.closed && (s.shares === 0n ? <p>No shares held.</p> : (
            <fieldset disabled={busy}>
              <legend>Withdraw in kind</legend>
              <p>
                Receive both assets in proportion to the shares redeemed. A withdrawal closes any resting
                rebalance order. Redeeming the final share closes this cohort permanently.
              </p>
              <label>
                Shares to redeem{" "}
                <input
                  inputMode="decimal"
                  value={shareAmount}
                  onChange={(e) => setShareAmount(e.target.value)}
                />
              </label>
              <button onClick={() => setShareAmount(formatUnits(s.shares, 18))}>Use all shares</button>
              {(shareError || previewError) && <p role="alert">{shareError || previewError}</p>}
              {output && quoteKey === key && (
                <p>
                  Expected and minimum received {display(output[0], 0)} and{" "}
                  {display(output[1], 1)}. Both minimums are enforced onchain.
                </p>
              )}
              <button
                disabled={!output || quoteKey !== key || !!shareError}
                onClick={() => output && act({ kind: "exit", shares, minima: output })}
              >
                Withdraw in kind
              </button>
            </fieldset>
          ))}
        </>
      )}
    </section>
  );
}
