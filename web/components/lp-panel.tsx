"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { type Address, formatUnits, getAbiItem, type Hash, parseUnits } from "viem";
import { pairClearinghouseAbi } from "@vennor/sdk";
import type { JourneyProps } from "../lib/client";
import { recentWindows } from "../lib/block-windows";
import { friendlyError } from "../lib/errors";
import { formatAmount, formatBps, formatTimestamp, fullAmount } from "../lib/format";
import { formatPolicyValue, type PolicyKey, policyLabels, tokenLabel } from "../lib/labels";
import {
  amountAtoms,
  type Amounts,
  floorAmount,
  confirmedLP,
  type LPAction,
  type LPSnapshot,
  maxSubscription,
  previewExit,
  previewSubscription,
  readLP,
  readTokenState,
  recentCollectedFees,
  sendLP,
  subscriptionBasket,
} from "../lib/lp";
import type { PairKey } from "../lib/workspace-roles";
import { Address as AddressChip, TxHash } from "./address";
import { FaucetButton } from "./faucet-button";
import { GasNotice } from "./gas-notice";
import { usePair } from "./pair-store";
import { TxStatus } from "./tx-status";
import type { WorkspaceWallet } from "./use-workspace-wallet";
import { useVisibleInterval } from "./use-visible-interval";
import { WalletAction } from "./wallet-action";

type ConnectedProps = JourneyProps & { pair?: PairKey; faucet?: Address };
type PreviewProps = { vault: Address; pair?: PairKey; connection: WorkspaceWallet; network: string };
/** Without a wallet session the panel previews a basket from the public pair snapshot. */
export type LPPanelProps = ConnectedProps | PreviewProps;
type LPActionId = "approve0" | "approve1" | "deposit" | "exit" | "activate";
type TxState = {
  id: LPActionId;
  phase: "wallet" | "confirming" | "refreshing" | "done" | "error";
  hash?: string;
  error?: unknown;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const testTokens = <span className="test-token-badge">Test tokens · no market price</span>;

export function LPPanel(props: LPPanelProps) {
  if (!("client" in props)) return <LPPreview {...props} />;
  return (
    <LPView
      key={[props.account, props.vault, props.deployment.chainId, props.deployment.buildId].join("/")}
      {...props}
    />
  );
}

function LPPreview({ vault, pair = "trading", connection, network }: PreviewProps) {
  const { snapshot, error, refresh } = usePair(pair);
  const [amount, setAmount] = useState("");
  const help = useId();
  const v = snapshot?.vaults.find((x) => same(x.address, vault));
  const symbols = snapshot?.symbols ?? [];
  const label = (n: 0 | 1) => tokenLabel(symbols, n);
  const shown = (value: string) => formatAmount(parseUnits(value, 18), 18);
  let basket: ReturnType<typeof previewSubscription> | undefined, entryError = "";
  if (v?.depositsOpen && amount) {
    try {
      basket = previewSubscription(amount, [v.assets[0]!, v.assets[1]!], v.supply);
    } catch (e) {
      entryError = friendlyError(e).message;
    }
  }
  return (
    <section className="journey-panel lp-panel" aria-label="Liquidity provider">
      <header>
        <h2>Vault position preview</h2>
      </header>
      {!v && error && (
        <p role="alert">
          {error} <button type="button" onClick={() => void refresh(true)}>Retry</button>
        </p>
      )}
      {!v && !error && <p>Loading vault state…</p>}
      {v && snapshot && (
        <>
          <p>
            {v.phase === "Closed"
              ? "This cohort is closed."
              : v.phase === "Setup"
              ? (v.supply === "0"
                ? "Cohort getting ready."
                : v.depositsOpen
                ? "Open for subscription."
                : "Deposits closed.")
              : "Active position."} Verified at block {snapshot.blockNumber}.
          </p>
          <dl>
            <dt>Vault assets</dt>
            <dd>
              {shown(v.assets[0]!)} {label(0)} · {shown(v.assets[1]!)} {label(1)} {testTokens}
            </dd>
            <dt>Total shares</dt>
            <dd>{shown(v.supply)}</dd>
          </dl>
          {v.depositsOpen && (
            <fieldset>
              <legend>Subscribe to this cohort</legend>
              <label>
                Basket size ({label(0)}){" "}
                <input
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  aria-describedby={help}
                />
              </label>
              <p id={help}>
                A basket holds both tokens in the vault's current ratio. Enter the {label(0)} side; the {label(1)}
                {" "}side and your shares follow.
              </p>
              {entryError && <p role="alert">{entryError}</p>}
              {basket && (
                <p>
                  Basket {formatAmount(basket.max0, 18)} {label(0)} and {formatAmount(basket.max1, 18)} {label(1)}.
                  Estimated shares {formatAmount(basket.minShares, 18)}, about {formatBps(basket.shareBps)} of the
                  vault. Preview. Connect to subscribe.
                </p>
              )}
            </fieldset>
          )}
        </>
      )}
      <WalletAction connection={connection} network={network} />
    </section>
  );
}

function LPView({ client, wallet, account, deployment, vault, faucet, onTransaction }: ConnectedProps) {
  const [snapshot, setSnapshot] = useState<LPSnapshot | null>(null),
    [error, setError] = useState(""),
    [tokenState, setTokenState] = useState<Awaited<ReturnType<typeof readTokenState>> | null>(null);
  const [reload, setReload] = useState(0),
    [amount, setAmount] = useState(""),
    [shareAmount, setShareAmount] = useState("");
  const [tx, setTx] = useState<TxState | null>(null),
    [output, setOutput] = useState<Amounts | null>(null),
    [previewError, setPreviewError] = useState("");
  const [updates, setUpdates] = useState<string[] | null>(null);
  const [collected, setCollected] = useState<Amounts | null>(null);
  const [historyError, setHistoryError] = useState(false), [historyReload, setHistoryReload] = useState(0);
  const [faucetShown, setFaucetShown] = useState(false);
  const live = useRef(true), inFlight = useRef(false);
  const help = useId(), faucetId = useId().replace(/:/g, "") + "-faucet";
  const shareBalanceId = useId(), withdrawalHintId = useId();
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setError("");
    readLP({ client, account, deployment, vault }).then((s) => {
      if (!active) return;
      setSnapshot(s);
      setTokenState(null);
    }).catch((e) => {
      if (active) setError(friendlyError(e).message);
    });
    return () => {
      active = false;
    };
  }, [client, account, deployment, vault, reload]);
  const head = snapshot?.block;
  useEffect(() => {
    if (!head) return;
    let active = true;
    setHistoryError(false);
    recentCollectedFees({ client, account, deployment, vault }, head).then((f) => {
      if (active) setCollected(f);
    }).catch(() => {
      if (active) {
        setCollected(null);
        setHistoryError(true);
      }
    });
    (async () => {
      const logs = (await Promise.all(recentWindows(head.number).map((range) =>
        client.getLogs({
          address: deployment.clearinghouse,
          event: getAbiItem({ abi: pairClearinghouseAbi, name: "VaultSettled" }),
          args: { vault },
          ...range,
        })
      ))).flat();
      if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash) throw Error("History changed.");
      if (active) setUpdates(logs.slice(-3).reverse().map((l) => l.transactionHash));
    })().catch(() => {
      if (active) {
        setUpdates(null);
        setHistoryError(true);
      }
    });
    return () => {
      active = false;
    };
  }, [head, historyReload, client, account, deployment, vault]);
  const readBalances = useCallback(async () => {
    const next = await readTokenState({ client, account, deployment, vault });
    if (live.current) setTokenState(next);
  }, [client, account, deployment, vault]);
  useVisibleInterval(() => {
    if (!inFlight.current) void readBalances().catch(() => {});
  }, 30_000);
  const s = snapshot;
  const symbols = s?.tokens.map((t) => t.symbol ?? undefined) ?? [];
  const label = (n: 0 | 1) => tokenLabel(symbols, n);
  const display = (v: bigint, n: 0 | 1) => formatAmount(v, deployment.decimals[n]) + " " + label(n);
  const held = (n: 0 | 1) => tokenState?.[n].balance ?? s?.tokens[n].balance ?? 0n;
  const allowed = (n: 0 | 1) => tokenState?.[n].allowance ?? s?.tokens[n].allowance ?? 0n;
  let basket: ReturnType<typeof subscriptionBasket> | undefined, entryError = "";
  if (s && amount) {
    try {
      basket = subscriptionBasket(amountAtoms(amount, deployment.decimals[0]), s.assets, s.supply);
    } catch (e) {
      entryError = friendlyError(e).message;
    }
  }
  const cap = (n: 0 | 1) => basket ? (n === 0 ? basket.max0 : basket.max1) : 0n;
  const lacking = basket ? ([0, 1] as const).filter((n) => held(n) < cap(n)) : [];
  const maxAmount = s ? maxSubscription([held(0), held(1)], s.assets, s.supply) : 0n;
  const needsTokens = !!s && !!faucet && (basket ? lacking.length > 0 : held(0) === 0n || held(1) === 0n);
  const [faucetStatus, setFaucetStatus] = useState({ cooling: false, blocked: false });
  // The faucet is a next step only while it can drip; during its cooldown the basket has to fit the balance.
  const faucetNext = needsTokens && !faucetStatus.cooling;
  const fillMax = () => setAmount(formatUnits(floorAmount(maxAmount, deployment.decimals[0]), deployment.decimals[0]));
  useEffect(() => {
    if (needsTokens) setFaucetShown(true);
  }, [needsTokens]);
  let shares = 0n, shareError = "";
  if (s && shareAmount) {
    try {
      shares = amountAtoms(shareAmount, 18);
      if (shares > s.shares) throw Error("Share amount exceeds your balance.");
    } catch (e) {
      shareError = friendlyError(e).message;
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
          setPreviewError("Withdrawal preview failed. " + friendlyError(e).message);
          setQuoteKey(key);
        }
      });
    }
    return () => {
      active = false;
    };
  }, [s, shares, shareError, key, client, account, deployment, vault]);
  const busy = tx !== null && (tx.phase === "wallet" || tx.phase === "confirming" || tx.phase === "refreshing");
  const withdrawal = !shareError && quoteKey === key ? output : null;
  const withdrawalHint = busy && tx.phase === "wallet" ? "Respond to the request in your wallet."
    : busy ? "Wait for the current transaction to finish."
    : !shareAmount ? "Enter a share amount to preview your withdrawal."
    : shareError || (quoteKey === key && previewError) || (!withdrawal && "Checking withdrawal amounts…");
  const labelFor = (id: LPActionId, idle: string) =>
    busy && tx.id === id
      ? tx.phase === "wallet" ? "Confirm in wallet…" : tx.phase === "confirming" ? "Waiting for confirmation…" : "Updating…"
      : idle;
  const done: Record<LPActionId, string> = {
    approve0: label(0) + " approved.",
    approve1: label(1) + " approved.",
    deposit: "Subscribed. Your shares are updated.",
    exit: "Withdrawal complete.",
    activate: "Cohort started.",
  };
  const txLabels: Record<LPActionId, string> = {
    approve0: "Approve " + label(0),
    approve1: "Approve " + label(1),
    deposit: "Subscribe",
    exit: "Withdraw in kind",
    activate: "Activate cohort",
  };
  const status = (...ids: LPActionId[]) =>
    tx && ids.includes(tx.id) && (
      <TxStatus
        phase={tx.phase}
        hash={tx.hash}
        error={tx.error}
        success={done[tx.id]}
        gas={{ account, client }}
      />
    );
  async function act(id: LPActionId, action: LPAction) {
    if (inFlight.current) return;
    inFlight.current = true;
    let sent: Hash | undefined;
    setTx({ id, phase: "wallet" });
    try {
      sent = await sendLP(
        { client, wallet, account, deployment, vault },
        action,
        () => live.current,
      );
      if (live.current) setTx({ id, phase: "confirming", hash: sent });
      onTransaction(sent, txLabels[id]);
      await confirmedLP(client, sent);
      if (live.current) setTx({ id, phase: "refreshing", hash: sent });
      const refreshed = await readLP({ client, account, deployment, vault }).catch(() => null);
      if (live.current) {
        if (refreshed) {
          setSnapshot(refreshed);
          setTokenState(null);
        }
        if (id === "deposit") setAmount("");
        if (id === "exit") setShareAmount("");
        setTx({ id, phase: "done", hash: sent });
        setReload((v) => v + 1);
      }
    } catch (e) {
      if (live.current) setTx({ id, phase: "error", hash: sent, error: e });
    } finally {
      inFlight.current = false;
    }
  }
  const showFaucet = !!faucet && (needsTokens || faucetShown);
  const unapproved = basket ? ([0, 1] as const).filter((n) => allowed(n) < cap(n)) : [];
  const subscribeHint = !basket ? ""
    : lacking.length ? "Subscribe unlocks once your balances cover the basket."
    : unapproved.length === 2 ? "Approve " + label(0) + " and " + label(1) + " first, one transaction each. Then subscribe."
    : unapproved.length === 1 ? "Approve " + label(unapproved[0]!) + ", then subscribe."
    : "";
  return (
    <section className="journey-panel lp-panel" aria-label="Liquidity provider">
      <header>
        <h2>Your vault position</h2>
        <button type="button" onClick={() => setReload((v) => v + 1)} disabled={busy}>Refresh</button>
      </header>
      {error && (
        <p role="alert">
          {error} <button type="button" onClick={() => setReload((v) => v + 1)}>Retry</button>
        </p>
      )}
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
            <dd>{display(s.assets[0], 0)} · {display(s.assets[1], 1)} {testTokens}</dd>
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
            <dt>Remaining lifetime rebalance budget</dt>
            <dd>{display(s.budget, 1)} · settlements spend it, and withdrawals shrink it in proportion to the shares redeemed</dd>
            <dt>Your shares</dt>
            <dd>{formatAmount(s.shares, 18)}</dd>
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
              <AddressChip value={s.identity.curator} label="Curator" />
            </p>
            {s.tokens.map((t, n) => (
              <p key={t.address}>
                <AddressChip value={t.address} label={label(n as 0 | 1)} source />
              </p>
            ))}
            <p>
              Deposits close {formatTimestamp(BigInt(s.identity.policy.depositClose))}. Management expires{" "}
              {formatTimestamp(BigInt(s.identity.policy.expiry))}.
            </p>
            <p>
              The curator can change the range and trade within these fixed limits. The budget caps rebalance
              execution costs. Your position remains exposed to market movements.
            </p>
            <dl>
              {(Object.keys(policyLabels) as PolicyKey[]).filter((k) => k in s.identity.policy).map((k) => (
                <div key={k}>
                  <dt>{policyLabels[k]}</dt>
                  <dd>
                    {formatPolicyValue(
                      k,
                      (s.identity.policy as Record<string, bigint | number | string>)[k]!,
                      deployment.decimals,
                      symbols,
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </details>
          {historyError && (
            <p>
              Couldn’t load history.{" "}
              <button type="button" onClick={() => setHistoryReload((v) => v + 1)}>Retry</button>
            </p>
          )}
          <details>
            <summary>Recent completed updates</summary>
            {updates === null
              ? <p>{historyError ? "Update history unavailable." : "Loading update history…"}</p>
              : updates.length
              ? updates.map((hash) => (
                <p key={hash}><TxHash hash={hash} /></p>
              ))
              : <p>No completed updates in the last 2,000 blocks.</p>}
            <p>
              Collected fees are included in vault assets. Lifetime collected fees are unavailable from the
              current position alone.
            </p>
          </details>
          {showFaucet && faucet && (
            <div id={faucetId} className={faucetNext ? "next-step" : undefined}>
              {faucetNext && s.setup && !s.depositsClosed && (faucetStatus.blocked
                ? <p><strong>Next step: get a little gas ETH.</strong> The faucet transaction needs it; then get {label(0)} and {label(1)} to subscribe.</p>
                : <p><strong>Next step: get test tokens.</strong> You need both {label(0)} and {label(1)} to subscribe.</p>)}
              <FaucetButton
                deployment={{ faucet, currencies: deployment.currencies, decimals: deployment.decimals }}
                account={account}
                client={client}
                wallet={wallet}
                primary={faucetNext}
                onTransaction={onTransaction}
                onFunded={readBalances}
                onStatus={setFaucetStatus}
              />
            </div>
          )}
          {!showFaucet && <GasNotice account={account} client={client} />}
          {s.setup && !s.depositsClosed && s.supply > 0n && (
            <fieldset disabled={busy}>
              <legend>Subscribe to this cohort</legend>
              <label>
                Basket size ({label(0)}){" "}
                <input
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  aria-describedby={help}
                />
              </label>{" "}
              <button type="button" disabled={maxAmount === 0n} onClick={fillMax}>
                Max
              </button>
              <p>
                Balance: {formatAmount(held(0), deployment.decimals[0])} {label(0)} ·{" "}
                {formatAmount(held(1), deployment.decimals[1])} {label(1)}
              </p>
              <p id={help}>
                A basket holds both tokens in the vault's current ratio. Enter the {label(0)} side; the {label(1)}
                {" "}side and your minimum shares follow. Max uses the most your balances allow.
              </p>
              {entryError && <p role="alert">{entryError}</p>}
              {basket && (
                <>
                  <p>
                    Basket payment {display(basket.max0, 0)} and {display(basket.max1, 1)}. Minimum shares{" "}
                    {formatAmount(basket.minShares, 18)}.
                  </p>
                  {lacking.map((n) => (
                    <p key={n} className="inline-warning" role="alert">
                      Not enough {label(n)}: this basket needs {formatAmount(cap(n), deployment.decimals[n])}, you have{" "}
                      {formatAmount(held(n), deployment.decimals[n])}.
                    </p>
                  ))}
                  {lacking.length > 0 && (
                    <p>
                      {faucet && !faucetStatus.cooling
                        ? <a href={"#" + faucetId}>Get test tokens</a>
                        : maxAmount > 0n
                        ? <button type="button" onClick={fillMax}>Use Max ({formatAmount(floorAmount(maxAmount, deployment.decimals[0]), deployment.decimals[0])} {label(0)} basket)</button>
                        : "Lower the basket size."}
                    </p>
                  )}
                  {([0, 1] as const).map((n) => (
                    <button
                      key={n}
                      type="button"
                      disabled={allowed(n) >= cap(n) || held(n) < cap(n)}
                      onClick={() => act(n === 0 ? "approve0" : "approve1", { kind: "approve", index: n, basket })}
                    >
                      {allowed(n) >= cap(n)
                        ? label(n) + " approved"
                        : labelFor(n === 0 ? "approve0" : "approve1", "Approve " + label(n))}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={([0, 1] as const).some((n) => allowed(n) < cap(n) || held(n) < cap(n))}
                    onClick={() => act("deposit", { kind: "subscribe", basket })}
                  >
                    {labelFor("deposit", "Subscribe")}
                  </button>
                  {!busy && subscribeHint && <p className="field-hint">{subscribeHint}</p>}
                </>
              )}
            </fieldset>
          )}
          {status("approve0", "approve1", "deposit")}
          {s.setup && s.depositsClosed && (
            <div>
              <p>{s.activationBlocker ?? "Ready to start"}</p>
              <button
                type="button"
                disabled={busy || !!s.activationBlocker}
                onClick={() => act("activate", { kind: "activate" })}
              >
                {labelFor("activate", "Activate cohort")}
              </button>
            </div>
          )}
          {status("activate")}
          {!s.closed && (s.shares === 0n ? <p>No shares held.</p> : (
            <fieldset disabled={busy}>
              <legend>Withdraw in kind</legend>
              <p>
                Receive both assets in proportion to the shares redeemed. A withdrawal closes any resting
                rebalance order. Redeeming the final share closes this cohort permanently.
              </p>
              <label>
                Shares to redeem{" "}
                <span className="share-entry">
                  <input
                    inputMode="decimal"
                    placeholder="0.25"
                    value={shareAmount}
                    aria-invalid={!!shareError}
                    aria-describedby={shareBalanceId + " " + withdrawalHintId}
                    onChange={(e) => setShareAmount(e.target.value)}
                  />
                  <span aria-hidden="true">shares</span>
                </span>
              </label>
              <p id={shareBalanceId}>Available {fullAmount(s.shares, 18)} {s.shares === 10n ** 18n ? "share" : "shares"}</p>
              <button type="button" onClick={() => setShareAmount(formatUnits(s.shares, 18))}>Use all shares</button>
              <div role="status" id={withdrawalHintId}>
                {withdrawalHint && <p>{withdrawalHint}</p>}
                {withdrawal && <p>
                  Expected and minimum received {display(withdrawal[0], 0)} and{" "}
                  {display(withdrawal[1], 1)}. Both minimums are enforced onchain.
                </p>}
              </div>
              <button
                type="button"
                disabled={!withdrawal}
                aria-describedby={withdrawalHintId}
                onClick={() => withdrawal && act("exit", { kind: "exit", shares, minima: withdrawal })}
              >
                {labelFor("exit", "Withdraw in kind")}
              </button>
            </fieldset>
          ))}
          {status("exit")}
        </>
      )}
    </section>
  );
}
