"use client";
import { GasNotice } from "./gas-notice";
import { ExternalSolverDesk } from "./external-solver-desk";
import { Address as AddressChip, mono0x, TxHash } from "./address";
import { TxStatus } from "./tx-status";
import { currentDeployment } from "../lib/client";
import { formatAmount, formatDecimal, formatTimestamp, fullAmount } from "../lib/format";
import { formatPolicyValue, policyLabels, tokenLabel } from "../lib/labels";
import { amountAtoms, confirmedLP, sendLP } from "../lib/lp";

import { useEffect, useRef, useState } from "react";
import { type Address, erc20Abi, type Hash, isHash } from "viem";
import {
  type FlowState,
  hasVennorPermissions,
  type Intent,
  readFlowState,
  strategyVaultAbi,
  vennorHookAbi,
} from "@vennor/sdk";
import {
  approveSolver,
  checkSolverAddress,
  closeOrder,
  curatorControl,
  desk,
  type DeskProps,
  draftIntent,
  executeReviewed,
  formatReferencePrice,
  type Instruction,
  curatorFlowError,
  ForeignFlowError,
  managementIssue,
  rebalanceReadyAt,
  type ManagementState,
  managementState,
  parseReferencePrice,
  postOrder,
  type Preference,
  ensLookupAvailable,
  flowSold,
  recoverOrder,
  resolveEnsName,
  reviewInstruction,
  reviewOrder,
  signInstruction,
  solverReview,
} from "../lib/curator";

const stringify = (value: unknown) =>
  JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v, 2);
type Review = Awaited<ReturnType<typeof reviewInstruction>>;
type Fill = Awaited<ReturnType<typeof solverReview>>;
type Action = {
  id: string;
  phase: "checking" | "wallet" | "confirming" | "refreshing" | "done" | "error";
  hash?: Hash;
  error?: unknown;
  success?: string;
};
const pendingLabels = {
  checking: "Checking…",
  wallet: "Confirm in wallet…",
  confirming: "Waiting for confirmation…",
  refreshing: "Refreshing…",
} as const;
const hashHint = "Enter a 0x… 66-character hash.";
const numbers = [
  "sellAmount",
  "minBuyAmount",
  "minLiquidity",
  "maxActionCostQuote",
  "maxExplicitFeeQuote",
  "minPriceWad",
  "maxPriceWad",
  "validAfter",
  "deadline",
  "nonce",
] as const;
const fieldLabel = (k: typeof numbers[number]) =>
  policyLabels[k] + (k === "validAfter" || k === "deadline" ? " · Unix seconds" : "");
const amount = (n: bigint, d: number) => formatAmount(n, d, 6);
const utc = (seconds: bigint | number | string) => formatTimestamp(BigInt(seconds));
/** The UTC date beside a Unix-seconds field, or why the text is not one. */
function unixDate(text: string) {
  if (!/^\d{1,11}$/.test(text)) return text ? "Enter whole Unix seconds" : "";
  return /^0+$/.test(text) ? "No limit" : utc(text);
}
/** Transaction names for the workspace's transaction list, by action id. */
const txNames: Record<string, string> = {
  open: "Approve opening", activate: "Activate vault", revoke: "Revoke opening consent", close: "Close resting order",
  post: "Post order", pause: "Pause or resume management", cancel: "Cancel nonce", execute: "Settle solver fill",
};
type PanelProps = DeskProps & { role?: "curator" | "solver" };
export function CuratorPanel(props: PanelProps) {
  // A changed role or deployment unmounts all transient reviews; the scoped private inbox survives account switches.
  return (
    <Desk
      key={[
        props.deployment.chainId,
        props.deployment.clearinghouse,
        props.vault,
        props.account,
        props.role,
      ].join("/")}
      {...props}
    />
  );
}
function Desk({ client, wallet, account, deployment: d, vault, onTransaction, role, faucet }: PanelProps) {
  const [state, setState] = useState<ManagementState>(),
    [draft, setDraft] = useState<Intent>(),
    [review, setReview] = useState<Review>(),
    [signed, setSigned] = useState<Instruction>();
  const [flow, setFlow] = useState<FlowState>(),
    [flowReview, setFlowReview] = useState<Awaited<ReturnType<typeof reviewOrder>>>();
  const [consent, setConsent] = useState(0n);
  const [initialPosting] = useState(() => {
    const hash = typeof window === "undefined" ? null : new URL(window.location.href).searchParams.get("openingTx");
    return hash && isHash(hash) ? hash : "";
  });
  const [recoverOpen, setRecoverOpen] = useState(!!initialPosting);
  const recoverRef = useRef<HTMLDetailsElement>(null);
  /** The curator's own order from another session blocks settlement until its terms are loaded: open the recovery form. */
  const onForeignFlow = (error: unknown) => {
    if (!(error instanceof ForeignFlowError)) return;
    setRecoverOpen(true);
    requestAnimationFrame(() => recoverRef.current?.scrollIntoView({ block: "center" }));
  };
  const [openingHash, setOpeningHash] = useState(initialPosting),
    [symbols, setSymbols] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [displayAmounts, setDisplayAmounts] = useState<Record<string, string>>({});
  const [solver, setSolver] = useState(""),
    [preference, setPreference] = useState<Preference>("match"),
    [solverRole, setSolverRole] = useState(role === "solver"),
    [cancelNonce, setCancelNonce] = useState("");
  const [action, setActionState] = useState<Action>(),
    [loadError, setLoadError] = useState(""),
    [selected, setSelected] = useState<Hash[]>([]),
    [fill, setFill] = useState<Fill>(),
    [approvals, setApprovals] = useState<Record<number, Hash>>({}),
    [refresh, setRefresh] = useState(0);
  const [resolvedSolver, setResolved] = useState<Address>();
  const solverCheck = checkSolverAddress(solver, account);
  const solverAddress = solverCheck.address ?? resolvedSolver;
  const ensCandidate = solverCheck.ens === true;
  const changeSolver = (value: string) => {
    setSolver(value.trim());
    setResolved(undefined);
    setSigned(undefined);
    setReview(undefined);
  };
  const mounted = useRef(true), inFlight = useRef(false), current = useRef<Action>(undefined);
  const busy = (!!action && action.phase !== "done" && action.phase !== "error");
  function setAction(next?: Action) {
    current.current = next;
    if (mounted.current) setActionState(next);
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (role === "solver" || !hasVennorPermissions(d.hook)) return;
    return client.watchContractEvent({
      address: d.hook,
      abi: vennorHookAbi,
      pollingInterval: 3000,
      onLogs: (logs) => {
        if (
          logs.some((log) =>
            ["TradingOpened", "OrderPosted", "OrderFilled", "OrderCleared"].includes(log.eventName)
          )
        ) setRefresh((n) => n + 1);
      },
    });
  }, [client, d.hook, role]);
  const [inboxVersion, setInboxVersion] = useState(0);
  const entries = desk.inbox(d, account);
  async function readVault() {
    const head = await currentDeployment(client, d),
      pin = { blockHash: head.verifiedBlockHash, requireCanonical: true } as const;
    const [s, order, names, until] = await Promise.all([
      managementState(client, head, vault),
      hasVennorPermissions(d.hook) ? readFlowState(client, head, vault, pin) : undefined,
      Promise.all(
        d.currencies.map((address) =>
          client.readContract({ ...pin, address, abi: erc20Abi, functionName: "symbol" })
        ),
      ),
      client.readContract({
        ...pin,
        address: vault,
        abi: strategyVaultAbi,
        functionName: "openConsentUntil",
      }),
    ]);
    return { s, order: order && { ...order, sold: await flowSold(client, order) }, names, until: BigInt(until) };
  }
  useEffect(() => {
    let live = true;
    readVault().then(({ s, order, names, until }) => {
      if (!live) return;
      setLoadError("");
      setState(s);
      setFlow(order);
      setSymbols(names);
      setConsent(until);
      setDraft((old) => old ?? draftIntent(d, s, BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))));
    }).catch(() => {
      if (live) setLoadError("Current management state could not be verified. Refresh the connection.");
    });
    return () => {
      live = false;
    };
  }, [client, d, vault, refresh]);
  const curator = d.vaults.find((v) => v.vault.toLowerCase() === vault.toLowerCase())!.curator;
  const owns = curator.toLowerCase() === account.toLowerCase();
  function update(i: Intent) {
    setDraft(i);
    setFlowReview(undefined);
    setReview(undefined);
    setSigned(undefined);
  }
  /** One action at a time. prompt marks actions that open the wallet; the work may return a success line. */
  async function run(id: string, work: () => Promise<string | void>, prompt = true) {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction({ id, phase: prompt ? "wallet" : "checking" });
    try {
      const text = await work();
      const last = current.current;
      setAction(
        text || last?.hash ? { id, phase: "done", hash: last?.hash, success: text || last?.success } : undefined,
      );
    } catch (error) {
      setAction({ id, phase: "error", error: owns ? curatorFlowError(error) : error, hash: current.current?.hash });
      if (owns) onForeignFlow(error);
    } finally {
      inFlight.current = false;
    }
  }
  const label = (id: string, text: string) =>
    action?.id === id && action.phase !== "done" && action.phase !== "error" ? pendingLabels[action.phase] : text;
  const status = (id: string) =>
    action?.id === id && (action.phase === "checking"
      ? <p className="tx-status" role="status">Checking…</p>
      : (
        <TxStatus
          phase={action.phase}
          hash={action.hash}
          error={action.error}
          success={action.success}
          gas={{ account, client }}
        />
      ));
  async function mined(hash: Hash, name?: string) {
    const id = current.current?.id ?? "";
    onTransaction(hash, name ?? txNames[id] ?? (/^approve[01]$/.test(id) ? "Approve " + sym(Number(id.slice(7)) as 0 | 1) : "Transaction"));
    setAction({ id, phase: "confirming", hash });
    const r = await confirmedLP(client, hash);
    setAction({ id, phase: "refreshing", hash });
    const latest = await readVault().catch(() => null);
    if (latest) {
      setState(latest.s);
      setFlow(latest.order);
      setSymbols(latest.names);
      setConsent(latest.until);
    } else setRefresh((n) => n + 1);
    setAction({ id, phase: "refreshing", hash, success: "Confirmed in block " + r.blockNumber + "." });
    return r.transactionHash;
  }
  async function confirmApproval(n: number, hash: Hash) {
    await confirmedLP(client, hash);
    setApprovals(({ [n]: _, ...rest }) => rest);
  }
  const issue = state && managementIssue(state);
  const readyIn = state && rebalanceReadyAt(state) !== null ? Number(rebalanceReadyAt(state)! - state.time) : null;
  useEffect(() => {
    if (readyIn === null) return;
    const timer = setTimeout(() => setRefresh((n) => n + 1), (readyIn + 1) * 1000);
    return () => clearTimeout(timer);
  }, [readyIn, state]);
  const sym = (i: 0 | 1) => tokenLabel(symbols, i);
  const unit = (zero: boolean) => sym(zero ? 0 : 1);
  const tickPrice = (tick: number) =>
    (Math.pow(1.0001, tick) * 10 ** (d.decimals[0] - d.decimals[1])).toLocaleString(undefined, {
      maximumSignificantDigits: 7,
    });
  function resetDisplayedAmounts() {
    setDisplayAmounts({});
    setFieldErrors({});
  }
  const priceUnit = sym(1) + " per " + sym(0);
  const referencePrice = (wad: string) => formatReferencePrice(BigInt(wad), ...d.decimals);
  /** Prices are shown to 6 decimals; the signed value keeps every digit and appears in a tooltip. */
  const shownPrice = (wad: string) => formatDecimal(referencePrice(wad), 6);
  const bounds = draft && draft.minPriceWad === draft.maxPriceWad
    ? "≈ " + shownPrice(draft.minPriceWad)
    : draft ? shownPrice(draft.minPriceWad) + "–" + shownPrice(draft.maxPriceWad) : "";
  const crossedBounds = draft?.minPriceWad && draft.maxPriceWad &&
    BigInt(draft.minPriceWad) > BigInt(draft.maxPriceWad);
  const invalidBounds = !draft?.minPriceWad || !draft.maxPriceWad || Boolean(crossedBounds);
  const badOpeningHash = openingHash !== "" && !isHash(openingHash);
  function fieldError(field: string, text?: string) {
    return text ? <p id={field + "-error"} role="alert">{text}</p> : null;
  }
  function input(k: typeof numbers[number]) {
    if (!draft) return null;
    const field = k + "-" + vault;
    if (k === "minPriceWad" || k === "maxPriceWad") {
      return (
        <div key={k}>
          <label htmlFor={field}>{fieldLabel(k)} · {priceUnit}</label>
          <input
            id={field}
            inputMode="decimal"
            value={displayAmounts[k] ?? (draft[k] ? shownPrice(draft[k]).replaceAll(",", "") : "")}
            title={draft[k] ? referencePrice(draft[k]) + " " + priceUnit : undefined}
            aria-invalid={!!fieldErrors[k]}
            aria-describedby={fieldErrors[k] ? field + "-error" : undefined}
            onChange={(e) => {
              const raw = e.target.value;
              setDisplayAmounts((prev) => ({ ...prev, [k]: raw }));
              let wad = "", issue = "";
              try {
                wad = String(parseReferencePrice(raw, ...d.decimals));
              } catch (err) {
                issue = err instanceof Error ? err.message : "Invalid price.";
              }
              setFieldErrors((prev) => ({ ...prev, [k]: issue }));
              update({ ...draft, [k]: wad });
            }}
          />
          {fieldError(field, fieldErrors[k])}
        </div>
      );
    }
    const tokenIndex = k === "sellAmount"
      ? (draft.sellToken0 ? 0 : 1)
      : k === "minBuyAmount"
      ? (draft.sellToken0 ? 1 : 0)
      : k === "maxActionCostQuote" || k === "maxExplicitFeeQuote"
      ? 1
      : null;
    const decimals = tokenIndex === null ? null : d.decimals[tokenIndex];
    const value = decimals === null
      ? draft[k]
      : displayAmounts[k] ?? (/^\d+$/.test(draft[k]) ? formatAmount(BigInt(draft[k]), decimals, 6).replaceAll(",", "") : "");
    // Until the field is edited the draft keeps the exact atoms, so the rounded prefill never changes what is signed.
    const exactValue = decimals !== null && /^\d+$/.test(draft[k]) ? fullAmount(BigInt(draft[k]), decimals) : undefined;
    return (
      <div key={k}>
        <label htmlFor={field}>
          {fieldLabel(k)}
          {tokenIndex !== null && " · " + sym(tokenIndex)}
        </label>
        <input
          id={field}
          inputMode={decimals === null ? "numeric" : "decimal"}
          value={value}
          title={displayAmounts[k] === undefined ? exactValue : undefined}
          aria-invalid={!!fieldErrors[k]}
          aria-describedby={fieldErrors[k] ? field + "-error" : undefined}
          onChange={(e) => {
            const raw = e.target.value.trim();
            if (decimals === null) {
              update({ ...draft, [k]: raw });
              return;
            }
            setDisplayAmounts((prev) => ({ ...prev, [k]: raw }));
            let atoms = "", issue = "";
            try {
              atoms = /^0+(\.0*)?$/.test(raw) ? "0" : String(amountAtoms(raw, decimals));
            } catch (err) {
              issue = err instanceof Error ? err.message : "Enter a positive decimal amount.";
            }
            setFieldErrors((prev) => ({ ...prev, [k]: issue }));
            update({ ...draft, [k]: atoms });
          }}
        />
        {(k === "validAfter" || k === "deadline") && <p className="field-hint" aria-live="polite">{unixDate(draft[k])}</p>}
        {fieldError(field, fieldErrors[k])}
      </div>
    );
  }
  const atoms = (n: string, side: 0 | 1) => [amount(BigInt(n), d.decimals[side]) + " " + sym(side), fullAmount(BigInt(n), d.decimals[side]) + " " + sym(side)] as const;
  const sold = draft?.sellToken0 === false ? 1 : 0;
  // Each row: the rounded value shown, and the exact signed value for its tooltip.
  const preview = draft && ([
    ["sellAmount", ...atoms(draft.sellAmount, sold)],
    ["minBuyAmount", ...atoms(draft.minBuyAmount, sold === 0 ? 1 : 0)],
    ["minPriceWad", shownPrice(draft.minPriceWad) + " " + priceUnit, referencePrice(draft.minPriceWad) + " " + priceUnit],
    ["maxPriceWad", shownPrice(draft.maxPriceWad) + " " + priceUnit, referencePrice(draft.maxPriceWad) + " " + priceUnit],
    ["maxActionCostQuote", ...atoms(draft.maxActionCostQuote, 1)],
    ["maxExplicitFeeQuote", ...atoms(draft.maxExplicitFeeQuote, 1)],
    ["validAfter", formatPolicyValue("validAfter", draft.validAfter, d.decimals, symbols), undefined],
    ["deadline", formatPolicyValue("deadline", draft.deadline, d.decimals, symbols), undefined],
  ] as const);
  return (
    <section className="panel connected-panel" aria-label={role === "solver" ? "Solver" : "Curator"}>
      {role !== "solver" && (
        <>
          <h2>Manage the vault</h2>
          {owns && <GasNotice account={account} client={client} />}
          {owns
            ? <p>You are this vault’s curator. Your signatures set its rebalance terms.</p>
            : <p className="capability-banner">
              You’re viewing as <AddressChip value={account} />. Only the vault curator, <AddressChip value={curator} />, can sign for
              this vault. Below is a read-only preview.
            </p>}
          {!state && !loadError && <p role="status">Reading the vault and reference price…</p>}
          {state && (
            <p>
              {issue ?? "Active mandate"} · Remaining budget {amount(state.budget, d.decimals[1])} {sym(1)}
            </p>
          )}
          {owns && state && state.phase !== 2 && !flow?.mark.tradingOpen &&
            state.time <= BigInt(state.v.policy.expiry) && (
            <div>
              <p>
                Authorize the current opening price for five minutes. Activate both vaults and make the
                opening swap while both consents are valid.
              </p>
              <button
                className="outline-button"
                disabled={busy}
                onClick={() =>
                  run("open", async () => {
                    await mined(
                      await curatorControl(client, wallet, d, account, vault, "open-five-minutes"),
                    );
                  })}
              >
                {label("open", "Approve opening for five minutes")}
              </button>
              {status("open")}
              {consent >= state.time && (
                <>
                  <p>Opening consent expires {utc(consent)}.</p>
                  {state.phase === 0 && state.time >= BigInt(state.v.policy.depositClose) && (
                    <>
                      <button
                        className="outline-button"
                        disabled={busy}
                        onClick={() =>
                          run("activate", async () => {
                            await mined(
                              await sendLP({ client, wallet, deployment: d, vault, account }, {
                                kind: "activate",
                              }),
                            );
                          })}
                      >
                        {label("activate", "Activate this vault")}
                      </button>
                      {status("activate")}
                    </>
                  )}
                  <button
                    className="outline-button"
                    disabled={busy}
                    onClick={() =>
                      run("revoke", async () => {
                        await mined(await curatorControl(client, wallet, d, account, vault, "revoke-open"));
                      })}
                  >
                    {label("revoke", "Revoke opening consent")}
                  </button>
                  {status("revoke")}
                </>
              )}
            </div>
          )}
          {flow && (
            <div className="management-review">
              <h3>Order in the pool</h3>
              <p>
                {flow.flow.open
                  ? `Posted ${amount(flow.flow.sellStart, d.decimals[flow.flow.sellToken0 ? 0 : 1])} ${
                    unit(flow.flow.sellToken0)
                  }. ${
                    flow.sold === null
                      ? "Filled amount unavailable."
                      : amount(flow.sold, d.decimals[flow.flow.sellToken0 ? 0 : 1]) + " sold so far."
                  }`
                  : flow.mark.tradingOpen
                  ? "Trading is open. The vault has no resting order."
                  : "Trading opens after activation, curator consent, and the first swap."}
              </p>
              <button className="outline-button" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
                Refresh order
              </button>
              {flow.flow.open && (owns || (!!state && state.time > flow.flow.deadline)) && (
                <>
                  <p>
                    {owns
                      ? "Closing releases the remaining inventory and invalidates the settlement authorization."
                      : "This order has expired. Anyone can close it to release the inventory back to the vault."}
                  </p>
                  <button
                    className="outline-button"
                    disabled={busy}
                    onClick={() =>
                      run("close", async () => {
                        await mined(await closeOrder(client, wallet, d, vault, account));
                        setFlowReview(undefined);
                        setReview(undefined);
                        setSigned(undefined);
                      })}
                  >
                    {label("close", "Close resting order")}
                  </button>
                  {status("close")}
                  {owns && (
                    <details ref={recoverRef} open={recoverOpen} onToggle={(e) => setRecoverOpen(e.currentTarget.open)}>
                      <summary>Recover original terms for settlement</summary>
                      <label>
                        Order posting transaction<input
                          className="mono-input"
                          style={{ width: "100%" }}
                          value={openingHash}
                          placeholder="0x…"
                          aria-invalid={badOpeningHash}
                          aria-describedby={badOpeningHash ? "opening-hash-error" : undefined}
                          onChange={(e) => setOpeningHash(e.target.value.trim())}
                        />
                      </label>
                      {badOpeningHash && <p id="opening-hash-error" role="alert">{mono0x(hashHint)}</p>}
                      <button
                        className="outline-button"
                        disabled={busy || !isHash(openingHash)}
                        onClick={() =>
                          run("recover", async () => {
                            update(await recoverOrder(client, d, vault, openingHash as Hash));
                            resetDisplayedAmounts();
                            return "Original terms loaded. Review the instruction to authorize settlement.";
                          }, false)}
                      >
                        {label("recover", "Load confirmed terms")}
                      </button>
                      {status("recover")}
                    </details>
                  )}
                </>
              )}
            </div>
          )}
          {owns && draft && state && (
            <>
              <h3>Curator instruction</h3>
              <p>
                Current range ≈ {tickPrice(state.position.lower)}–{tickPrice(state.position.upper)}{" "}
                {priceUnit}.
              </p>
              <fieldset disabled={busy || Boolean(issue)}>
                <legend>Update terms</legend>
                <label>
                  Sell token<select
                    value={draft.sellToken0 ? "0" : "1"}
                    onChange={(e) => {
                      resetDisplayedAmounts();
                      update({ ...draft, sellToken0: e.target.value === "0" });
                    }}
                  >
                    <option value="0">{sym(0)}</option>
                    <option value="1">{sym(1)}</option>
                  </select>
                </label>
                {(["sellAmount", "minBuyAmount", "maxActionCostQuote", "maxExplicitFeeQuote"] as const).map(
                  input,
                )}
                <details>
                  <summary>Range, reference limits and validity</summary>
                  {(["lower", "upper"] as const).map((k) => (
                    <label key={k}>
                      Proposed {k} tick<input
                        type="number"
                        step={d.tickSpacing}
                        value={Number.isFinite(draft[k]) ? draft[k] : ""}
                        onChange={(e) => update({ ...draft, [k]: e.target.valueAsNumber })}
                      />
                    </label>
                  ))}
                  {([
                    "minLiquidity",
                    "minPriceWad",
                    "maxPriceWad",
                    "validAfter",
                    "deadline",
                    "nonce",
                  ] as const)
                    .map(input)}
                </details>
                {crossedBounds && <p role="alert">The minimum reference price exceeds the maximum.</p>}
                {flow && !flow.flow.open && (
                  <>
                    <button
                      className="outline-button"
                      disabled={!flow.mark.tradingOpen || invalidBounds}
                      onClick={() =>
                        run("review-order", async () => {
                          setReview(undefined);
                          setSigned(undefined);
                          setFlowReview(await reviewOrder(client, d, draft));
                        }, false)}
                    >
                      {label("review-order", "Review order for public swaps")}
                    </button>
                    {status("review-order")}
                    {flowReview && (
                      <div className="management-review">
                        <h4>Public swap order</h4>
                        <p>Accepted price {bounds} {priceUnit}.</p>
                        <p>
                          Sell {amount(BigInt(draft.sellAmount), d.decimals[draft.sellToken0 ? 0 : 1])}{" "}
                          {unit(draft.sellToken0)} for at least{" "}
                          {amount(BigInt(draft.minBuyAmount), d.decimals[draft.sellToken0 ? 1 : 0])}{" "}
                          {unit(!draft.sellToken0)}{" "}
                          across the full rebalance. The hook enforces the corresponding limit on each fill.
                        </p>
                        <p>
                          Order expires {utc(draft.deadline)}. Posting uses one
                          typed signature and one wallet transaction. Settling the remainder needs a
                          separate signature.
                        </p>
                        <button
                          className="primary-button"
                          onClick={() =>
                            run("post", async () => {
                              const hash = await postOrder(
                                client,
                                wallet,
                                d,
                                account,
                                draft,
                                flowReview.preview.digest,
                                () => mounted.current,
                              );
                              setOpeningHash(await mined(hash));
                              setFlowReview(undefined);
                              return "Order posted. Opposing swaps can now fill it. Review these same terms to authorize settlement.";
                            })}
                        >
                          {label("post", "Sign and post order")}
                        </button>
                        {status("post")}
                      </div>
                    )}
                  </>
                )}
              </fieldset>
              {role === "curator" && <ExternalSolverDesk client={client} wallet={wallet} account={account} deployment={d}
                vault={vault} role="curator" symbols={symbols} draft={draft} secondary={!!flowReview || !!review}
                blocked={issue || (invalidBounds ? "Enter valid price bounds before inviting solvers." : null)}
                onTransaction={onTransaction} onError={onForeignFlow}
                onReopen={(intent) => {
                  if (stringify(intent) === stringify(draft)) return;
                  resetDisplayedAmounts();
                  update(intent);
                }} />}
              <fieldset disabled={busy || Boolean(issue)}>
                <legend>Instruct a specific solver</legend>
                <label>
                  Solver address or ENS name<input
                    value={solver}
                    placeholder={ensLookupAvailable ? "0x… or name.eth" : "0x…"}
                    className="mono-input"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-invalid={solver !== "" && !!solverCheck.issue && !ensCandidate}
                    aria-describedby="solver-address-status"
                    onChange={(e) => changeSolver(e.target.value)}
                  />
                </label>
                {ensCandidate && !resolvedSolver && ensLookupAvailable && (
                  <>
                    <button
                      className="outline-button"
                      onClick={() =>
                        run("ens", async () => {
                          setResolved(await resolveEnsName(solver));
                          setReview(undefined);
                          setSigned(undefined);
                        }, false)}
                    >
                      {label("ens", "Resolve ENS on Ethereum")}
                    </button>
                    {status("ens")}
                  </>
                )}
                <div id="solver-address-status">
                  {solverAddress
                    ? (
                      <p className="field-ok">
                        The instruction will be prepared for <AddressChip value={solverAddress} />{ensCandidate && " (" + solver + ")"}.
                        {solverCheck.note && " " + solverCheck.note}
                      </p>
                    )
                    : ensCandidate && !ensLookupAvailable
                    ? <p role="status">ENS lookup isn't available here. Paste the <code>0x</code> address.</p>
                    : ensCandidate
                    ? (action?.id === "ens" && action.phase === "error" ? null : <p role="status">Resolve the ENS name to review its address.</p>)
                    : solver
                    ? <p role="alert" className="field-error">{mono0x(solverCheck.issue ?? "")}</p>
                    : <p className="field-hint">{mono0x(solverCheck.issue ?? "")}</p>}
                </div>
                {solverAddress !== account && (
                  <button
                    className="outline-button"
                    onClick={() => changeSolver(account)}
                  >
                    Use connected wallet
                  </button>
                )}
                <label>
                  Routing preference<select
                    value={preference}
                    onChange={(e) => {
                      setPreference(e.target.value as Preference);
                      setSigned(undefined);
                      setReview(undefined);
                    }}
                  >
                    <option value="match">Try matching first</option>
                    <option value="independent">Execute independently</option>
                  </select>
                </label>
                <button
                  className="outline-button"
                  disabled={!solverAddress || invalidBounds}
                  onClick={() =>
                    run("review", async () => {
                      setFlowReview(undefined);
                      setReview(await reviewInstruction(client, d, draft, true));
                    }, false)}
                >
                  {label("review", flow?.flow.open ? "Review settlement of the remainder" : "Review solver instruction")}
                </button>
                {status("review")}
              </fieldset>
              <button
                className="outline-button"
                disabled={busy || !!issue}
                onClick={() =>
                  run("reload", async () => {
                    const s = await managementState(client, await currentDeployment(client, d), vault);
                    setState(s);
                    resetDisplayedAmounts();
                    update(draftIntent(d, s, BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))));
                    return "Loaded the vault's current range and inventory.";
                  }, false)}
              >
                {label("reload", "Refresh instruction")}
              </button>
              {status("reload")}
              {review && (
                <div className="management-review">
                  <h4>Signing review</h4>
                  <p>
                    Sell {amount(BigInt(draft.sellAmount), d.decimals[draft.sellToken0 ? 0 : 1])}{" "}
                    {unit(draft.sellToken0)}. New price range ≈{" "}
                    {tickPrice(draft.lower)}–{tickPrice(draft.upper)} {priceUnit}.
                  </p>
                  <p>
                    Accepted price {bounds} {priceUnit}. Instruction expires {utc(draft.deadline)}. The most this
                    rebalance can cost the vault is {amount(BigInt(draft.maxActionCostQuote), d.decimals[1])} {sym(1)}.
                  </p>
                  <p>
                    Gross minimum {amount(
                      review.preview.atSignedLimits.buyAmountGross,
                      d.decimals[draft.sellToken0 ? 1 : 0],
                    )} {unit(!draft.sellToken0)} · Fee ceiling{" "}
                    {amount(review.preview.atSignedLimits.explicitFeeQuote, d.decimals[1])} {sym(1)}
                  </p>
                  <p>
                    At those limits, {sym(0)} changes by{" "}
                    {amount(review.preview.atSignedLimits.delta0, d.decimals[0])} and {sym(1)} by{" "}
                    {amount(review.preview.atSignedLimits.delta1, d.decimals[1])}. Budget left if the full cost is charged:{" "}
                    {amount(review.state.budget - BigInt(draft.maxActionCostQuote), d.decimals[1])} {sym(1)}.
                  </p>
                  <p>
                    Designated inbox{" "}
                    {solverAddress && <AddressChip value={solverAddress} />}. Anyone holding this signature can settle within the
                    displayed limits.
                  </p>
                  <details>
                    <summary>Typed data and digest</summary>
                    <pre>{stringify(review.preview.typedData)}</pre>
                    <code>{review.preview.digest}</code>
                  </details>
                  <button
                    className="primary-button"
                    disabled={busy || !!signed || !!issue || !solverAddress}
                    onClick={() =>
                      run("sign", async () => {
                        setSigned(
                          await signInstruction(
                            client,
                            wallet,
                            account,
                            d,
                            draft,
                            solverAddress!,
                            preference,
                          ),
                        );
                        return "Signed. Submit the instruction to the private solver desk.";
                      })}
                  >
                    {label("sign", "Sign instruction")}
                  </button>
                  {status("sign")}
                  {signed && (
                    <>
                      <button
                        className="primary-button"
                        disabled={busy}
                        onClick={() =>
                          run("submit", async () => {
                            await reviewInstruction(client, d, signed.intent);
                            desk.submit(d, signed);
                            setInboxVersion((n) => n + 1);
                            return "Delivered to the solver in this tab. Switch to the designated wallet account to execute. Reloading clears this private inbox.";
                          }, false)}
                      >
                        {label("submit", "Submit to solver")}
                      </button>
                      {status("submit")}
                    </>
                  )}
                </div>
              )}
              <details>
                <summary>Pause and cancellation</summary>
                <p>
                  Cancelling an unused nonce prevents its execution. Close an open order to revoke its
                  settlement.
                </p>
                <button
                  className="outline-button"
                  disabled={busy}
                  onClick={() =>
                    run("pause", async () => {
                      await mined(
                        await curatorControl(
                          client,
                          wallet,
                          d,
                          account,
                          vault,
                          state.paused ? "resume" : "pause",
                        ),
                        state.paused ? "Resume management" : "Pause management",
                      );
                      setReview(undefined);
                      setSigned(undefined);
                    })}
                >
                  {label("pause", state.paused ? "Resume management" : "Pause management")}
                </button>
                {status("pause")}
                <label>
                  Nonce to cancel<input
                    inputMode="numeric"
                    value={cancelNonce}
                    onChange={(e) => setCancelNonce(e.target.value.trim())}
                  />
                </label>
                <button
                  className="outline-button"
                  disabled={busy || !/^\d+$/.test(cancelNonce)}
                  onClick={() =>
                    run("cancel", async () => {
                      await mined(
                        await curatorControl(
                          client,
                          wallet,
                          d,
                          account,
                          vault,
                          "cancel",
                          BigInt(cancelNonce),
                        ),
                      );
                      setReview(undefined);
                      setSigned(undefined);
                    })}
                >
                  {label("cancel", "Cancel nonce")}
                </button>
                {status("cancel")}
              </details>
            </>
          )}
          {!owns && (
            <div className="management-review">
              <h3>What the curator signs</h3>
              {preview && draft
                ? (
                  <dl>
                    {preview.map(([k, v, exact]) => (
                      <div key={k}>
                        <dt>{policyLabels[k]}</dt>
                        <dd title={exact}>{v}</dd>
                      </div>
                    ))}
                    <div>
                      <dt>Proposed range</dt>
                      <dd>≈ {tickPrice(draft.lower)}–{tickPrice(draft.upper)} {priceUnit}</dd>
                    </div>
                  </dl>
                )
                : !loadError && <p role="status">Reading the terms a curator would sign…</p>}
              <p className="field-hint">Built from the vault’s current state.</p>
            </div>
          )}
        </>
      )}
      {role !== "curator" && (
        <>
          <h2>Solver desk</h2>
          <ExternalSolverDesk client={client} wallet={wallet} account={account} deployment={d}
            vault={vault} role="solver" symbols={symbols} onTransaction={onTransaction} faucet={faucet} />
          {(entries.length > 0 || !!fill || action?.id === "execute") && <>
          <h3>Same-tab solver inbox</h3>
          <p>
            Private to this browser tab. Matching requests wait up to 10 seconds before independent review.
            The solver offers a 15 bps spread on residual inventory, charges zero explicit fee and pays
            network costs.
          </p>
          {role !== "solver" && (
            <button
              className="outline-button"
              disabled={busy}
              onClick={() => {
                setSolverRole(!solverRole);
                setFill(undefined);
              }}
            >
              {solverRole ? "Leave solver role" : "Act as funded solver"}
            </button>
          )}
          {solverRole && (
            <div data-version={inboxVersion}>
              <p>
                Solver <AddressChip value={account} />
              </p>
              {entries.length === 0
                ? (
                  <p>
                    No instructions for this solver. A curator can submit a request in this tab before
                    switching accounts.
                  </p>
                )
                : entries.map((r) => (
                  <div key={r.digest}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.includes(r.digest)}
                        disabled={busy}
                        onChange={(e) => {
                          setSelected(
                            e.target.checked
                              ? [...selected, r.digest]
                              : selected.filter((v) => v !== r.digest),
                          );
                          setFill(undefined);
                        }}
                      />{" "}
                      Nonce {r.intent.nonce} · {r.preference === "match" ? "matching requested" : "independent"} ·
                      expires {utc(r.intent.deadline)}
                    </label>{" "}
                    Vault <AddressChip value={r.intent.vault} />
                  </div>
                ))}
              {!!entries.length && (
                <p>
                  Select one instruction for independent execution or two for a match. Each vault keeps its
                  signed bounds.
                </p>
              )}
              <button
                className="outline-button"
                disabled={busy || !selected.length || selected.length > 2}
                onClick={() =>
                  run("fill", async () => {
                    setFill(undefined);
                    setFill(
                      await solverReview(
                        client,
                        d,
                        entries.filter((r) => selected.includes(r.digest)),
                        account,
                      ),
                    );
                  }, false)}
              >
                {label("fill", "Review solver fill")}
              </button>
              {status("fill")}
              {fill && (
                <>
                  <h4>{fill.call.mode === "single" ? "Independent fill" : "Paired fill"}</h4>
                  {fill.legs.map((l) => (
                    <div key={l.row.digest}>
                      <strong>Vault <AddressChip value={l.row.intent.vault} /></strong>
                      {l.resumed && (
                        <p>
                          Flow already sold{" "}
                          {amount(l.flowSold, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}{" "}
                          {unit(l.row.intent.sellToken0)}. The residual is the solver’s risk: fills that
                          land before inclusion shrink it, and the payment scales with it.
                        </p>
                      )}
                      <p>
                        Matched sale {amount(l.matchedSell, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}
                        {" "}
                        · Residual sale{" "}
                        {amount(l.residualSell, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}{" "}
                        {unit(l.row.intent.sellToken0)} · Gross output{" "}
                        {amount(l.buyAmountGross, d.decimals[l.row.intent.sellToken0 ? 1 : 0])}{" "}
                        {unit(!l.row.intent.sellToken0)} · Fee 0 {sym(1)}
                      </p>
                      <p>
                        Net {sym(0)} {amount(l.delta0, d.decimals[0])} · Net {sym(1)}{" "}
                        {amount(l.delta1, d.decimals[1])}
                      </p>
                      <details>
                        <summary>Signed vault limits</summary>
                        <pre>{stringify(l.row.intent)}</pre>
                      </details>
                    </div>
                  ))}
                  {fill.funding.map((f, n) => {
                    const pending = approvals[n], id = "approve" + n, token = sym(n as 0 | 1);
                    return (
                      <div key={f.address}>
                        <p>
                          Required {amount(f.required, d.decimals[n])} {token} · Solver balance{" "}
                          {amount(f.balance, d.decimals[n])} · Allowance {amount(f.allowance, d.decimals[n])}
                        </p>
                        {f.allowance < f.required && (
                          <>
                            <button
                              className="outline-button"
                              disabled={busy || !!pending || f.balance < f.required}
                              onClick={() =>
                                run(id, async () => {
                                  const rows = fill.legs.map((l) => l.row);
                                  const hash = await approveSolver(client, wallet, d, account, fill, n);
                                  setApprovals((prev) => ({ ...prev, [n]: hash }));
                                  await mined(hash);
                                  setApprovals(({ [n]: _, ...rest }) => rest);
                                  setFill(await solverReview(client, d, rows, account));
                                })}
                            >
                              {label(id, "Approve exact " + token + " payment")}
                            </button>
                            {status(id)}
                            {pending && !busy && (
                              <p role="status">
                                Approval pending: <TxHash hash={pending} />{" "}
                                <button
                                  className="outline-button"
                                  onClick={() =>
                                    run(id, async () => {
                                      await confirmApproval(n, pending);
                                      setFill(await solverReview(client, d, fill.legs.map((l) => l.row), account));
                                    }, false)}
                                >
                                  Check again
                                </button>
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                  <button
                    className="outline-button"
                    disabled={busy ||
                      fill.funding.some((f) => f.balance < f.required || f.allowance < f.required)}
                    onClick={() =>
                      run("execute", async () => {
                        await mined(await executeReviewed(client, wallet, d, account, fill));
                        fill.legs.forEach((l) => desk.remove(l.row.digest));
                        setSelected([]);
                        setFill(undefined);
                      })}
                  >
                    {label("execute", "Simulate and execute " + (fill.call.mode === "paired" ? "pair" : "independently"))}
                  </button>
                  {status("execute")}
                </>
              )}
            </div>
          )}
          </>}
        </>
      )}
      {loadError && <p role="alert">{loadError}</p>}
    </section>
  );
}
