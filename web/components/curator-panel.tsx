"use client";
import { ExternalSolverDesk } from "./external-solver-desk";
import { currentDeployment } from "../lib/client";
import { confirmedLP, sendLP } from "../lib/lp";

import { useEffect, useRef, useState } from "react";
import {
  type Address,
  createPublicClient,
  erc20Abi,
  formatUnits,
  getAddress,
  type Hash,
  http,
  isAddress,
  zeroAddress,
} from "viem";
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
  closeOrder,
  curatorControl,
  desk,
  type DeskProps,
  draftIntent,
  executeReviewed,
  formatReferencePrice,
  type Instruction,
  managementIssue,
  type ManagementState,
  managementState,
  parseReferencePrice,
  postOrder,
  type Preference,
  recoverOrder,
  reviewInstruction,
  reviewOrder,
  signInstruction,
  solverReview,
} from "../lib/curator";

const compact = (address: string) => address.slice(0, 6) + "…" + address.slice(-4);
const stringify = (value: unknown) =>
  JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v, 2);
type Review = Awaited<ReturnType<typeof reviewInstruction>>;
type Fill = Awaited<ReturnType<typeof solverReview>>;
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
const labels = {
  sellAmount: "Sell quantity",
  minBuyAmount: "Minimum gross output",
  minLiquidity: "Minimum resulting liquidity",
  maxActionCostQuote: "Maximum action cost",
  maxExplicitFeeQuote: "Maximum solver fee",
  minPriceWad: "Minimum reference price",
  maxPriceWad: "Maximum reference price",
  validAfter: "Valid from · Unix seconds",
  deadline: "Expires · Unix seconds",
  nonce: "Instruction nonce",
};
const amount = (n: bigint, d: number) => formatUnits(n, d);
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
function Desk({ client, wallet, account, deployment: d, vault, onTransaction, role }: PanelProps) {
  const [state, setState] = useState<ManagementState>(),
    [draft, setDraft] = useState<Intent>(),
    [review, setReview] = useState<Review>(),
    [signed, setSigned] = useState<Instruction>();
  const [flow, setFlow] = useState<FlowState>(),
    [flowReview, setFlowReview] = useState<Awaited<ReturnType<typeof reviewOrder>>>();
  const [consent, setConsent] = useState(0n);
  const [initialPosting] = useState(() => {
    const hash = typeof window === "undefined" ? null : new URL(window.location.href).searchParams.get("openingTx");
    return hash && /^0x[\da-f]{64}$/i.test(hash) ? hash : "";
  });
  const [openingHash, setOpeningHash] = useState(initialPosting),
    [symbols, setSymbols] = useState(["token0", "token1"]);
  const [priceErrors, setPriceErrors] = useState<Record<string, string>>({});
  const [displayAmounts, setDisplayAmounts] = useState<Record<string, string>>({});
  const [solver, setSolver] = useState(""),
    [preference, setPreference] = useState<Preference>("match"),
    [solverRole, setSolverRole] = useState(role === "solver"),
    [cancelNonce, setCancelNonce] = useState("");
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [selected, setSelected] = useState<Hash[]>([]),
    [fill, setFill] = useState<Fill>(),
    [refresh, setRefresh] = useState(0);
  const [resolvedSolver, setResolved] = useState<Address>();
  const solverAddress = isAddress(solver) && solver !== zeroAddress ? getAddress(solver) : resolvedSolver;
  const ensCandidate = solver.trim().toLowerCase().endsWith(".eth");
  const changeSolver = (value: string) => {
    setSolver(value.trim());
    setResolved(undefined);
    setSigned(undefined);
    setReview(undefined);
    setError("");
  };
  const mounted = useRef(true), inFlight = useRef(false);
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
    return { s, order, names, until: BigInt(until) };
  }
  useEffect(() => {
    let live = true;
    readVault().then(({ s, order, names, until }) => {
      if (!live) return;
      setState(s);
      setFlow(order);
      setSymbols(names);
      setConsent(until);
      setDraft((old) => old ?? draftIntent(d, s, BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))));
    }).catch(() => {
      if (live) setError("Current management state could not be verified. Refresh the connection.");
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
    setMessage("");
  }
  async function run(work: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (e) {
      const v = e as { code?: number; shortMessage?: string; message?: string };
      setError(
        v.code === 4001 || /user (rejected|denied)/i.test(v.shortMessage ?? v.message ?? "")
          ? "Request cancelled."
          : v.shortMessage ?? v.message?.split("\n")[0] ?? "Request failed.",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function mined(hash: Hash) {
    onTransaction(hash);
    setMessage("Checking your transaction…");
    const r = await confirmedLP(client, hash);
    const latest = await readVault();
    setState(latest.s);
    setFlow(latest.order);
    setSymbols(latest.names);
    setConsent(latest.until);
    setMessage("Confirmed in block " + r.blockNumber + ".");
    return r.transactionHash;
  }
  const issue = state && managementIssue(state);
  const unit = (zero: boolean) => symbols[zero ? 0 : 1];
  const tickPrice = (tick: number) =>
    (Math.pow(1.0001, tick) * 10 ** (d.decimals[0] - d.decimals[1])).toLocaleString(undefined, {
      maximumSignificantDigits: 7,
    });
  function resetDisplayedAmounts() {
    setDisplayAmounts({});
    setPriceErrors({});
  }
  const priceUnit = symbols[1] + " per " + symbols[0];
  const referencePrice = (wad: string) => formatReferencePrice(BigInt(wad), ...d.decimals);
  const crossedBounds = draft?.minPriceWad && draft.maxPriceWad &&
    BigInt(draft.minPriceWad) > BigInt(draft.maxPriceWad);
  const invalidBounds = !draft?.minPriceWad || !draft.maxPriceWad || Boolean(crossedBounds);
  function input(k: typeof numbers[number]) {
    if (!draft) return null;
    if (k === "minPriceWad" || k === "maxPriceWad") {
      const field = k + "-" + vault;
      return (
        <div key={k}>
          <label htmlFor={field}>{labels[k]} · {priceUnit}</label>
          <input
            id={field}
            inputMode="decimal"
            value={displayAmounts[k] ?? (draft[k] ? referencePrice(draft[k]) : "")}
            aria-invalid={!!priceErrors[k]}
            aria-describedby={priceErrors[k] ? field + "-error" : undefined}
            onChange={(e) => {
              const raw = e.target.value;
              setDisplayAmounts((prev) => ({ ...prev, [k]: raw }));
              let wad = "", issue = "";
              try {
                wad = String(parseReferencePrice(raw, ...d.decimals));
              } catch (err) {
                issue = err instanceof Error ? err.message : "Invalid price.";
              }
              setPriceErrors((prev) => ({ ...prev, [k]: issue }));
              update({ ...draft, [k]: wad });
            }}
          />
          {priceErrors[k] && <p id={field + "-error"} role="status">{priceErrors[k]}</p>}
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
      : displayAmounts[k] ?? (/^\d+$/.test(draft[k]) ? formatUnits(BigInt(draft[k]), decimals) : "");
    return (
      <label key={k}>
        {labels[k]}
        {tokenIndex !== null && ` · ${symbols[tokenIndex]}`}
        <input
          inputMode={decimals === null ? "numeric" : "decimal"}
          value={value}
          onChange={(e) => {
            const raw = e.target.value;
            if (decimals === null) {
              update({ ...draft, [k]: raw });
              return;
            }
            setDisplayAmounts((prev) => ({ ...prev, [k]: raw }));
            const [whole = "", fraction = ""] = raw.split(".");
            const atoms = /^\d+([.]\d*)?$/.test(raw) && raw.length < 340 && fraction.length <= decimals
              ? BigInt(whole + fraction.padEnd(decimals, "0")).toString()
              : "";
            update({ ...draft, [k]: atoms });
          }}
        />
      </label>
    );
  }
  return (
    <section className="panel connected-panel" aria-label={role === "solver" ? "Solver" : "Curator"}>
      {role !== "solver" && (
        <>
          <h2>Manage the vault</h2>
          <p>
            Selected curator <code>{curator}</code>
          </p>
          {!state && <p role="status">Reading the vault and reference price…</p>}
          {state && (
            <p>
              {issue ?? "Active mandate"} · Remaining budget {amount(state.budget, d.decimals[1])}{" "}
              {symbols[1]}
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
                  run(async () => {
                    await mined(
                      await curatorControl(client, wallet, d, account, vault, "open-five-minutes"),
                    );
                  })}
              >
                Approve opening for five minutes
              </button>
              {consent >= state.time && (
                <>
                  <p>Opening consent expires {new Date(Number(consent) * 1000).toLocaleTimeString()}.</p>
                  {state.phase === 0 && state.time >= BigInt(state.v.policy.depositClose) && (
                    <button
                      className="outline-button"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await mined(
                            await sendLP({ client, wallet, deployment: d, vault, account }, {
                              kind: "activate",
                            }),
                          );
                        })}
                    >
                      Activate this vault
                    </button>
                  )}
                  <button
                    className="outline-button"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await mined(await curatorControl(client, wallet, d, account, vault, "revoke-open"));
                      })}
                  >
                    Revoke opening consent
                  </button>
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
              {flow.flow.open && (
                <>
                  <p>
                    Closing releases the remaining inventory and invalidates the settlement authorization.
                  </p>
                  <button
                    className="outline-button"
                    disabled={busy || (!owns && (!state || state.time <= flow.flow.deadline))}
                    onClick={() =>
                      run(async () => {
                        await mined(await closeOrder(client, wallet, d, vault, account));
                        setFlowReview(undefined);
                        setReview(undefined);
                        setSigned(undefined);
                      })}
                  >
                    Close resting order
                  </button>
                  {owns && (
                    <details open={initialPosting ? true : undefined}>
                      <summary>Recover original terms for settlement</summary>
                      <label>
                        Order posting transaction<input
                          value={openingHash}
                          placeholder="0x…"
                          onChange={(e) => setOpeningHash(e.target.value)}
                        />
                      </label>
                      <button
                        className="outline-button"
                        disabled={busy || !/^0x[0-9a-fA-F]{64}$/.test(openingHash)}
                        onClick={() =>
                          run(async () => {
                            update(await recoverOrder(client, d, vault, openingHash as Hash));
                            resetDisplayedAmounts();
                            setMessage(
                              "Original terms loaded. Review the instruction to authorize settlement.",
                            );
                          })}
                      >
                        Load confirmed terms
                      </button>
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
                token1 per token0.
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
                    <option value="0">{symbols[0]} · {d.decimals[0]} decimals</option>
                    <option value="1">{symbols[1]} · {d.decimals[1]} decimals</option>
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
                        run(async () => {
                          setReview(undefined);
                          setSigned(undefined);
                          setFlowReview(await reviewOrder(client, d, draft));
                        })}
                    >
                      Review order for public swaps
                    </button>
                    {flowReview && (
                      <div className="management-review">
                        <h4>Public swap order</h4>
                        <p>Reference bounds {referencePrice(draft.minPriceWad)}–{referencePrice(draft.maxPriceWad)} {priceUnit}.</p>
                        <p>
                          Sell {amount(BigInt(draft.sellAmount), d.decimals[draft.sellToken0 ? 0 : 1])}{" "}
                          {unit(draft.sellToken0)} for at least{" "}
                          {amount(BigInt(draft.minBuyAmount), d.decimals[draft.sellToken0 ? 1 : 0])}{" "}
                          {unit(!draft.sellToken0)}{" "}
                          across the full rebalance. The hook enforces the corresponding limit on each fill.
                        </p>
                        <p>
                          Expires{" "}
                          {new Date(Number(draft.deadline) * 1000).toLocaleTimeString()}. Posting uses one
                          typed signature and one wallet transaction. Settling the remainder needs a
                          separate signature.
                        </p>
                        <button
                          className="outline-button"
                          onClick={() =>
                            run(async () => {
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
                              setMessage(
                                "Order posted. Opposing swaps can now fill it. Review these same terms to authorize settlement.",
                              );
                            })}
                        >
                          Sign and post order
                        </button>
                      </div>
                    )}
                  </>
                )}
              </fieldset>
              {role === "curator" && <ExternalSolverDesk client={client} wallet={wallet} account={account} deployment={d}
                vault={vault} role="curator" symbols={symbols} draft={draft}
                blocked={issue || (invalidBounds ? "Enter valid price bounds before inviting solvers." : null)}
                onTransaction={onTransaction} />}
              <fieldset disabled={busy || Boolean(issue)}>
                <legend>Direct solver handoff in this tab</legend>
                <label>
                  Solver address or ENS name<input
                    value={solver}
                    placeholder="0x… or name.eth"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) => changeSolver(e.target.value)}
                  />
                </label>
                {ensCandidate && !resolvedSolver && (
                  <button
                    className="outline-button"
                    onClick={() =>
                      run(async () => {
                        const { mainnet } = await import("viem/chains");
                        const { normalize } = await import("viem/ens");
                        const resolver = createPublicClient({ chain: mainnet, transport: http() });
                        const result = await resolver.getEnsAddress({ name: normalize(solver) });
                        if (!result || result === zeroAddress) {
                          throw Error("This ENS name has no Ethereum address.");
                        }
                        setResolved(getAddress(result));
                        setReview(undefined);
                        setSigned(undefined);
                      })}
                  >
                    Resolve ENS on Ethereum
                  </button>
                )}
                {solverAddress
                  ? (
                    <p>
                      This tab will deliver the instruction to <code>{solverAddress}</code>.
                    </p>
                  )
                  : (
                    <p role="status">
                      {ensCandidate
                        ? "Resolve the ENS name to review its address."
                        : "Enter a valid nonzero Ethereum address or an ENS name."}
                    </p>
                  )}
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
                    run(async () => {
                      setFlowReview(undefined);
                      setReview(await reviewInstruction(client, d, draft, true));
                    })}
                >
                  {flow?.flow.open ? "Review settlement of the remainder" : "Review solver instruction"}
                </button>
              </fieldset>
              <button
                className="outline-button"
                disabled={busy || !!issue}
                onClick={() =>
                  run(async () => {
                    const s = await managementState(client, await currentDeployment(client, d), vault);
                    setState(s);
                    resetDisplayedAmounts();
                    update(draftIntent(d, s, BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))));
                    setMessage("Loaded fresh range, inventory and position epoch.");
                  })}
              >
                Refresh instruction
              </button>
              {review && (
                <div className="management-review">
                  <h4>Signing review</h4>
                  <p>
                    Sell {amount(BigInt(draft.sellAmount), d.decimals[draft.sellToken0 ? 0 : 1])}{" "}
                    {unit(draft.sellToken0)}. Proposed range ≈{" "}
                    {tickPrice(draft.lower)}–{tickPrice(draft.upper)} token1 per token0, with at least{" "}
                    {draft.minLiquidity} liquidity units.
                  </p>
                  <p>
                    Reference bounds {referencePrice(draft.minPriceWad)}–{referencePrice(draft.maxPriceWad)}
                    {" "}
                    {priceUnit}. Expires{" "}
                    {new Date(Number(draft.deadline) * 1000).toLocaleString()}. Maximum charged cost{" "}
                    {amount(BigInt(draft.maxActionCostQuote), d.decimals[1])} token1.
                  </p>
                  <p>
                    Gross minimum {amount(
                      review.preview.atSignedLimits.buyAmountGross,
                      d.decimals[draft.sellToken0 ? 1 : 0],
                    )} {unit(!draft.sellToken0)} · Fee ceiling{" "}
                    {amount(review.preview.atSignedLimits.explicitFeeQuote, d.decimals[1])} token1
                  </p>
                  <p>
                    At those limits, token0 changes by{" "}
                    {amount(review.preview.atSignedLimits.delta0, d.decimals[0])} and token1 by{" "}
                    {amount(review.preview.atSignedLimits.delta1, d.decimals[1])}. Budget at maximum cost
                    {" "}
                    {amount(review.state.budget - BigInt(draft.maxActionCostQuote), d.decimals[1])} token1.
                  </p>
                  <p>
                    Designated inbox{" "}
                    <code>{solverAddress}</code>. Anyone holding this signature can settle within the
                    displayed limits.
                  </p>
                  <details>
                    <summary>Typed data and digest</summary>
                    <pre>{stringify(review.preview.typedData)}</pre>
                    <code>{review.preview.digest}</code>
                  </details>
                  <button
                    className="outline-button"
                    disabled={busy || !!signed || !!issue || !solverAddress}
                    onClick={() =>
                      run(async () => {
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
                        setMessage("Signed. Submit the instruction to the private solver desk.");
                      })}
                  >
                    Sign instruction
                  </button>
                  {signed && (
                    <button
                      className="outline-button"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await reviewInstruction(client, d, signed.intent);
                          desk.submit(d, signed);
                          setInboxVersion((n) => n + 1);
                          setMessage(
                            "Delivered to the solver in this tab. Switch to the designated wallet account to execute. Reloading clears this private inbox.",
                          );
                        })}
                    >
                      Submit to solver
                    </button>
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
                    run(async () => {
                      await mined(
                        await curatorControl(
                          client,
                          wallet,
                          d,
                          account,
                          vault,
                          state.paused ? "resume" : "pause",
                        ),
                      );
                      setReview(undefined);
                      setSigned(undefined);
                    })}
                >
                  {state.paused ? "Resume management" : "Pause management"}
                </button>
                <label>
                  Nonce to cancel<input
                    inputMode="numeric"
                    value={cancelNonce}
                    onChange={(e) => setCancelNonce(e.target.value)}
                  />
                </label>
                <button
                  className="outline-button"
                  disabled={busy || !/^\d+$/.test(cancelNonce)}
                  onClick={() =>
                    run(async () => {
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
                  Cancel nonce
                </button>
              </details>
            </>
          )}
          {!owns && <p>Connect the selected curator wallet to review and sign an update.</p>}
        </>
      )}
      {role !== "curator" && (
        <>
          <h2>Solver desk</h2>
          <ExternalSolverDesk client={client} wallet={wallet} account={account} deployment={d}
            vault={vault} role="solver" symbols={symbols} onTransaction={onTransaction} />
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
                Solver <code>{account}</code>
              </p>
              {entries.length === 0
                ? (
                  <p>
                    No instructions for this solver. A curator can submit a request in this tab before
                    switching accounts.
                  </p>
                )
                : entries.map((r) => (
                  <label key={r.digest}>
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
                    Vault {compact(r.intent.vault)} · nonce {r.intent.nonce} ·{" "}
                    {r.preference === "match" ? "matching requested" : "independent"} · expires{" "}
                    {new Date(Number(r.intent.deadline) * 1000).toLocaleString()}
                  </label>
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
                  run(async () => {
                    setFill(undefined);
                    setFill(
                      await solverReview(
                        client,
                        d,
                        entries.filter((r) => selected.includes(r.digest)),
                        account,
                      ),
                    );
                  })}
              >
                Review solver fill
              </button>
              {fill && (
                <>
                  <h4>{fill.call.mode === "single" ? "Independent fill" : "Paired fill"}</h4>
                  {fill.legs.map((l) => (
                    <div key={l.row.digest}>
                      <strong>Vault {compact(l.row.intent.vault)}</strong>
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
                        {unit(!l.row.intent.sellToken0)} · Fee 0 token1
                      </p>
                      <p>
                        Net token0 {amount(l.delta0, d.decimals[0])} · Net token1{" "}
                        {amount(l.delta1, d.decimals[1])}
                      </p>
                      <details>
                        <summary>Signed vault limits</summary>
                        <pre>{stringify(l.row.intent)}</pre>
                      </details>
                    </div>
                  ))}
                  {fill.funding.map((f, n) => (
                    <div key={f.address}>
                      <p>
                        Required {amount(f.required, d.decimals[n])} token{n} · Solver balance{" "}
                        {amount(f.balance, d.decimals[n])} · Allowance {amount(f.allowance, d.decimals[n])}
                      </p>
                      {f.allowance < f.required && (
                        <button
                          className="outline-button"
                          disabled={busy || f.balance < f.required}
                          onClick={() =>
                            run(async () => {
                              const rows = fill.legs.map((l) => l.row);
                              await mined(await approveSolver(client, wallet, d, account, fill, n));
                              setFill(await solverReview(client, d, rows, account));
                            })}
                        >
                          Approve exact token{n} requirement
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    className="outline-button"
                    disabled={busy ||
                      fill.funding.some((f) => f.balance < f.required || f.allowance < f.required)}
                    onClick={() =>
                      run(async () => {
                        await mined(await executeReviewed(client, wallet, d, account, fill));
                        fill.legs.forEach((l) => desk.remove(l.row.digest));
                        setSelected([]);
                        setFill(undefined);
                      })}
                  >
                    Simulate and execute {fill.call.mode === "paired" ? "pair" : "independently"}
                  </button>
                </>
              )}
            </div>
          )}
        </>
      )}
      {busy && <p role="status">Checking the action. Confirm any request in your wallet.</p>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
