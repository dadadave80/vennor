"use client";
import { currentDeployment } from "../lib/client";

import { useEffect, useState } from "react";
import { type Address, formatUnits, type Hash, isAddress } from "viem";
import { type Intent } from "@vennor/sdk";
import {
  approveSolver,
  curatorControl,
  desk,
  type DeskProps,
  draftIntent,
  executeReviewed,
  type Instruction,
  managementIssue,
  type ManagementState,
  managementState,
  type Preference,
  reviewInstruction,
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
  maxActionCostQuote: "Maximum action cost · token1 atoms",
  maxExplicitFeeQuote: "Maximum solver fee · token1 atoms",
  minPriceWad: "Minimum reference · atomic WAD",
  maxPriceWad: "Maximum reference · atomic WAD",
  validAfter: "Valid from · Unix seconds",
  deadline: "Expires · Unix seconds",
  nonce: "Instruction nonce",
};
const amount = (n: bigint, d: number) => formatUnits(n, d);
export function CuratorPanel(props: DeskProps) {
  // A changed role or deployment unmounts all transient reviews; the scoped private inbox survives account switches.
  return (
    <Desk
      key={[props.deployment.chainId, props.deployment.clearinghouse, props.vault, props.account].join("/")}
      {...props}
    />
  );
}
function Desk({ client, wallet, account, deployment: d, vault, onTransaction }: DeskProps) {
  const [state, setState] = useState<ManagementState>(),
    [draft, setDraft] = useState<Intent>(),
    [review, setReview] = useState<Review>(),
    [signed, setSigned] = useState<Instruction>();
  const [solver, setSolver] = useState(""),
    [preference, setPreference] = useState<Preference>("match"),
    [solverRole, setSolverRole] = useState(false),
    [cancelNonce, setCancelNonce] = useState("");
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [selected, setSelected] = useState<Hash[]>([]),
    [fill, setFill] = useState<Fill>(),
    [refresh, setRefresh] = useState(0);
  const [inboxVersion, setInboxVersion] = useState(0);
  const entries = desk.inbox(d, account);
  useEffect(() => {
    let live = true;
    currentDeployment(client, d).then((head) => managementState(client, head, vault)).then((s) => {
      if (!live) return;
      setState(s);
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
    setReview(undefined);
    setSigned(undefined);
    setMessage("");
  }
  async function run(work: () => Promise<void>) {
    if (busy) return;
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
      setBusy(false);
    }
  }
  async function mined(hash: Hash) {
    onTransaction(hash);
    setMessage("Checking your transaction…");
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw Error("The transaction reverted. Refresh before retrying.");
    setRefresh((n) => n + 1);
    setMessage("Confirmed in block " + r.blockNumber + ".");
  }
  const issue = state && managementIssue(state);
  const unit = (zero: boolean) => zero ? "token0" : "token1";
  const tickPrice = (tick: number) =>
    (Math.pow(1.0001, tick) * 10 ** (d.decimals[0] - d.decimals[1])).toLocaleString(undefined, {
      maximumSignificantDigits: 7,
    });
  const referencePrice = (wad: string) =>
    formatUnits(BigInt(wad) * 10n ** BigInt(d.decimals[0]), 18 + d.decimals[1]);
  function input(k: typeof numbers[number]) {
    if (!draft) return null;
    return (
      <label key={k}>
        {labels[k]} {k === "sellAmount"
          ? unit(draft.sellToken0) + " atoms"
          : k === "minBuyAmount"
          ? unit(!draft.sellToken0) + " atoms"
          : ""}
        <input
          inputMode="numeric"
          value={draft[k]}
          onChange={(e) => update({ ...draft, [k]: e.target.value })}
        />
      </label>
    );
  }
  return (
    <section className="panel connected-panel" aria-label="Manager and solver">
      <h2>Management</h2>
      <p>
        Selected curator <code>{curator}</code>
      </p>
      {!state && <p role="status">Reading the vault and reference price…</p>}
      {state && (
        <p>{issue ?? "Active mandate"} · Remaining budget {amount(state.budget, d.decimals[1])} token1</p>
      )}
      {owns && state?.phase === 0 && (
        <div>
          <p>
            Activation and the pool’s first swap need your consent to open at the current price. It lasts
            one hour at most; approve again to extend it.
          </p>
          <button
            className="outline-button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await mined(await curatorControl(client, wallet, d, account, vault, "approve-open"));
              })}
          >
            Approve opening for one hour
          </button>
        </div>
      )}
      {owns && draft && state && (
        <>
          <h3>Curator instruction</h3>
          <p>
            Current range ≈ {tickPrice(state.position.lower)}–{tickPrice(state.position.upper)}{" "}
            token1 per token0. Enter token quantities in atomic units.
          </p>
          <fieldset disabled={busy || Boolean(issue)}>
            <legend>Update terms</legend>
            <label>
              Sell token<select
                value={draft.sellToken0 ? "0" : "1"}
                onChange={(e) => update({ ...draft, sellToken0: e.target.value === "0" })}
              >
                <option value="0">Token0 · {d.decimals[0]} decimals</option>
                <option value="1">Token1 · {d.decimals[1]} decimals</option>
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
              {(["minLiquidity", "minPriceWad", "maxPriceWad", "validAfter", "deadline", "nonce"] as const)
                .map(input)}
            </details>
            <label>
              Execution provider’s solver address<input
                value={solver}
                placeholder="0x…"
                onChange={(e) => {
                  setSolver(e.target.value);
                  setSigned(undefined);
                  setReview(undefined);
                }}
              />
            </label>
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
              disabled={!isAddress(solver)}
              onClick={() =>
                run(async () => {
                  setReview(await reviewInstruction(client, d, draft, true));
                })}
            >
              Review update
            </button>
          </fieldset>
          <button
            className="outline-button"
            disabled={busy || !!issue}
            onClick={() =>
              run(async () => {
                const s = await managementState(client, await currentDeployment(client, d), vault);
                setState(s);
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
                {unit(draft.sellToken0)}. Proposed range ≈ {tickPrice(draft.lower)}–{tickPrice(draft.upper)}
                {" "}
                token1 per token0, with at least {draft.minLiquidity} liquidity units.
              </p>
              <p>
                Reference bounds {referencePrice(draft.minPriceWad)}–{referencePrice(draft.maxPriceWad)}{" "}
                token1 per token0. Expires{" "}
                {new Date(Number(draft.deadline) * 1000).toLocaleString()}. Maximum charged cost{" "}
                {amount(BigInt(draft.maxActionCostQuote), d.decimals[1])} token1.
              </p>
              <p>
                Gross minimum{" "}
                {amount(review.preview.atSignedLimits.buyAmountGross, d.decimals[draft.sellToken0 ? 1 : 0])}
                {" "}
                {unit(!draft.sellToken0)} · Fee ceiling{" "}
                {amount(review.preview.atSignedLimits.explicitFeeQuote, d.decimals[1])} token1
              </p>
              <p>
                At those limits, token0 changes by{" "}
                {amount(review.preview.atSignedLimits.delta0, d.decimals[0])} and token1 by{" "}
                {amount(review.preview.atSignedLimits.delta1, d.decimals[1])}. Budget at maximum cost{" "}
                {amount(review.state.budget - BigInt(draft.maxActionCostQuote), d.decimals[1])} token1.
              </p>
              <p>
                This instruction may execute independently or with another vault, within the limits shown.
              </p>
              <details>
                <summary>Typed data and digest</summary>
                <pre>{stringify(review.preview.typedData)}</pre>
                <code>{review.preview.digest}</code>
              </details>
              <button
                className="outline-button"
                disabled={busy || !!signed || !!issue}
                onClick={() =>
                  run(async () => {
                    setSigned(
                      await signInstruction(client, wallet, account, d, draft, solver as Address, preference),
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
              Management controls preserve shareholder withdrawals. Cancelling a nonce covers both execution
              routes.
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
                    await curatorControl(client, wallet, d, account, vault, "cancel", BigInt(cancelNonce)),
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
      <h3>Solver desk</h3>
      <p>
        Private to this browser tab. Matching requests wait up to 10 seconds before independent review. The
        solver offers a 15 bps spread on residual inventory, charges zero explicit fee and pays network costs.
      </p>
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
      {solverRole && (
        <div data-version={inboxVersion}>
          <p>
            Solver <code>{account}</code>
          </p>
          {entries.length === 0
            ? (
              <p>
                No instructions for this solver. A curator can submit a request in this tab before switching
                accounts.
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
                      e.target.checked ? [...selected, r.digest] : selected.filter((v) => v !== r.digest),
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
              Select one instruction for independent execution or two for a match. Each vault keeps its signed
              bounds.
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
                    entries.filter((r) =>
                      selected.includes(r.digest)
                    ),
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
                      Flow already sold {amount(l.flowSold, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}{" "}
                      {unit(l.row.intent.sellToken0)}. The residual is the solver’s risk: fills that land
                      before inclusion shrink it, and the payment scales with it.
                    </p>
                  )}
                  <p>
                    Matched sale {amount(l.matchedSell, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}{" "}
                    · Residual sale {amount(l.residualSell, d.decimals[l.row.intent.sellToken0 ? 0 : 1])}{" "}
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
      {busy && <p role="status">Checking the action. Confirm any request in your wallet.</p>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
