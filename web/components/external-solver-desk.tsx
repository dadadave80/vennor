"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { bytesToHex, formatUnits, type Hash, type Hex } from "viem";
import {
  externalQuoteDigest, parseExternalAward, parseExternalQuote, parseExternalRfq, verifyExternalQuote,
  type ExternalAward, type ExternalQuote, type ExternalRfq, type Intent,
} from "@vennor/sdk";
import { currentDeployment, walletMessage, type JourneyProps } from "../lib/client";
import { amountAtoms, confirmedLP } from "../lib/lp";
import {
  approveExternal, executeExternal, externalFunding, externalReceipt, inspectExternalRfq,
  signExternalAward, signExternalQuote, signExternalRfq,
} from "../lib/external-solver";
import { downloadHandoff, inviteId, readHandoffFile, readSolverInvitation, solverInvitation } from "../lib/solver-handoff";
import styles from "./external-solver.module.css";

type Props = JourneyProps & { role: "curator" | "solver"; symbols: string[]; draft?: Intent; blocked?: string | null };
type Reading = Awaited<ReturnType<typeof inspectExternalRfq>>;
type Funding = Awaited<ReturnType<typeof externalFunding>>;
type Proof = Awaited<ReturnType<typeof externalReceipt>>;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const compact = (a: string) => a.slice(0, 8) + "…" + a.slice(-6);
function atTime(value: string) {
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().replace("T", " ").slice(0, 19) + " UTC" : value + " (Unix seconds)";
}
const relay = "/api/solver-rfqs";
async function exchange(path: string, body?: ExternalRfq | ExternalQuote, createKey?: string) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET", credentials: "omit", cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(15000),
    ...(body ? { headers: { "Content-Type": "application/json", ...(createKey && { "X-Vennor-Create-Key": createKey }) }, body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw Error(res.status === 410 ? "This invitation has expired." : res.status === 429
    ? "The relay is busy. Try again shortly." : "The relay could not deliver this request.");
  return res.json();
}
function FileAction({ label, busy, onFile }: { label: string; busy: boolean; onFile: (file: File) => void }) {
  return <label className={styles.file}>
    {label}
    <input aria-label={label} type="file" accept=".json,application/json" disabled={busy} onChange={e => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = "";
      if (file) onFile(file);
    }} />
  </label>;
}
export function ExternalSolverDesk(s: Props) {
  const { account, client, deployment: d, vault, role, symbols, draft, blocked, onTransaction } = s;
  const curator = role === "curator";
  const vaultName = same(vault, d.vaults[0].vault) ? "A" : "B";
  const [request, setRequest] = useState<ExternalRfq>();
  const [reading, setReading] = useState<Reading>();
  const [room, setRoom] = useState("");
  const publisherKey = useRef("");
  const [invitation, setInvitation] = useState("");
  const [offers, setOffers] = useState<ExternalQuote[]>([]);
  const [selected, select] = useState<Hash>();
  const [award, setAward] = useState<ExternalAward>();
  const [funding, setFunding] = useState<Funding>();
  const [payment, setPayment] = useState("");
  const [proof, setProof] = useState<Proof>();
  const [settlementHash, setHash] = useState("");
  const [submitted, setSubmitted] = useState<Hash>();
  const [busy, setBusy] = useState(false), active = useRef(false), mounted = useRef(true);
  const [notice, setNotice] = useState(""), [error, setError] = useState("");
  const quote = offers.find(q => externalQuoteDigest(q, d) === selected);
  const sell = request?.intent.sellToken0 === false ? 1 : 0, buy = sell === 0 ? 1 : 0;
  const amount = (n: bigint | string, index: number) => formatUnits(BigInt(n), d.decimals[index]) + " " + symbols[index];
  const [invite, setInvite] = useState<ReturnType<typeof readSolverInvitation>>();
  const exchangeHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    mounted.current = true;
    try {
      const invitation = readSolverInvitation(window.location.hash);
      setInvite(invitation);
      if (invitation || window.location.hash === "#external-solvers") {
        exchangeHeading.current?.focus({ preventScroll: true });
        exchangeHeading.current?.scrollIntoView({ block: "start", behavior: "instant" });
      }
    } catch (e) { setError(walletMessage(e)); }
    return () => { mounted.current = false; };
  }, [curator]);
  async function run(action: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true); setError(""); setNotice("");
    try { await action(); }
    catch (e) { if (mounted.current) setError(walletMessage(e)); }
    finally { active.current = false; if (mounted.current) setBusy(false); }
  }
  function reset() {
    setRequest(undefined); setReading(undefined); setOffers([]); select(undefined); setAward(undefined);
    setFunding(undefined); setRoom(""); setProof(undefined); setPayment(""); setHash(""); setSubmitted(undefined);
    setInvitation(""); setInvite(undefined); setNotice(""); setError("");
  }
  async function openRequest(input: unknown, roomId = "") {
    const r = parseExternalRfq(input, d);
    if (!same(r.intent.vault, vault)) {
      const which = d.vaults.findIndex(v => same(v.vault, r.intent.vault));
      throw Error(which >= 0 ? "Choose Vault " + (which === 0 ? "A" : "B") + " to open this request." : "This request belongs to another deployment.");
    }
    const live = await inspectExternalRfq(s, r);
    if (!mounted.current) return;
    reset();
    setRequest(r); setReading(live); setRoom(roomId);
    setInvitation(solverInvitation(location.origin, vaultName, r, roomId));
  }
  async function openInvite() {
    if (!invite) return;
    if ("room" in invite) {
      const { request } = await exchange(relay + "/" + invite.room);
      await openRequest(request, invite.room);
    } else await openRequest(invite.request);
  }
  async function issue() {
    if (!draft || blocked) throw Error(blocked || "Choose the curator’s terms first.");
    const r = await signExternalRfq(s, draft);
    let id = "";
    try {
      const available = await exchange(relay);
      if (available.available !== true) throw Error("Portable handoff");
      publisherKey.current ||= bytesToHex(crypto.getRandomValues(new Uint8Array(32))).slice(2);
      const created = await exchange(relay, r, publisherKey.current);
      if (typeof created.id === "string" && inviteId.test(created.id)) id = created.id;
    } catch { /* Portable delivery is also available when the relay is offline. */ }
    await openRequest(r, id);
    if (!mounted.current) return;
    setNotice(id ? "Invite ready. Signed offers can be delivered to this desk." :
      "Portable request ready. Ask each solver to return its signed quote file.");
  }
  async function checkedQuote(input: unknown, r: ExternalRfq) {
    const q = parseExternalQuote(input, r, d);
    await verifyExternalQuote(client, await currentDeployment(client, d), r, q);
    return q;
  }
  function addOffers(rows: ExternalQuote[]) {
    setOffers(previous => {
      const unique = new Map(previous.map(q => [externalQuoteDigest(q, d), q]));
      for (const q of rows) unique.set(externalQuoteDigest(q, d), q);
      return Array.from(unique.values()).sort((a, b) => BigInt(a.offeredBuy) === BigInt(b.offeredBuy)
        ? 0 : BigInt(a.offeredBuy) > BigInt(b.offeredBuy) ? -1 : 1);
    });
  }
  async function refresh() {
    if (!request) return;
    const next = await inspectExternalRfq(s, request);
    setReading(next);
    if (!curator || !room) { setNotice("Request checked against the current block."); return; }
    const rows: unknown = (await exchange(relay + "/" + room)).quotes;
    if (!Array.isArray(rows) || rows.length > 64) throw Error("Unexpected relay response.");
    const verified: ExternalQuote[] = [];
    let ignored = 0;
    // Compare each submitted signature at one chain head and bound concurrent wallet RPC reads.
    for (let offset = 0; offset < rows.length; offset += 4) {
      const batch = await Promise.allSettled(rows.slice(offset, offset + 4).map(async raw => {
        const q = parseExternalQuote(raw, request, d);
        await verifyExternalQuote(client, next.d, request, q);
        return q;
      }));
      for (const item of batch) {
        if (item.status === "fulfilled") verified.push(item.value);
        else ignored++;
      }
    }
    addOffers(verified);
    setNotice(verified.length + (verified.length === 1 ? " signed quote verified." : " signed quotes verified.") +
      (ignored ? " " + ignored + " expired or invalid offers omitted." : ""));
  }
  async function signQuote() {
    if (!request || !reading) return;
    const fresh = await inspectExternalRfq(s, request);
    if (fresh.remainingSell !== reading.remainingSell) {
      setReading(fresh); setPayment("");
      throw Error("A swap changed the remainder. Enter a payment for the new amount.");
    }
    const deadline = BigInt(request.intent.deadline), window = fresh.now + 180n;
    const q = await signExternalQuote(s, request, amountAtoms(payment, d.decimals[buy]), deadline < window ? deadline : window, fresh.remainingSell);
    addOffers([q]); select(externalQuoteDigest(q, d));
    if (room) {
      try { await exchange(relay + "/" + room, q); setNotice("Signed quote delivered to the curator."); return; }
      catch { setNotice("Quote signed. Relay delivery failed. Download the quote and send it to the curator."); return; }
    }
    setNotice("Quote signed. Download it and send it to the curator.");
  }
  async function importPacket(file: File) {
    const raw = await readHandoffFile(file);
    if (!raw || typeof raw !== "object" || !("request" in raw) || !("quote" in raw) || !("award" in raw)) throw Error("Choose the private settlement packet supplied by the curator.");
    const r = parseExternalRfq(raw.request, d);
    if (!same(r.intent.vault, vault)) throw Error("Choose the vault named in the settlement packet.");
    const q = parseExternalQuote(raw.quote, r, d), a = parseExternalAward(raw.award, r, q, d);
    if (!same(q.solver, account)) throw Error("Connect the solver wallet named in the selected quote.");
    const [live, balance] = await Promise.all([inspectExternalRfq(s, r), externalFunding(s, r, q, a)]);
    if (!mounted.current) return;
    reset(); setRequest(r); setOffers([q]); select(externalQuoteDigest(q, d)); setReading(live); setAward(a); setFunding(balance);
    setNotice("Curator authorization verified. Review the exact payment before settlement.");
  }
  async function loadProof(hash: Hex) {
    if (!request || !quote) return;
    const result = await externalReceipt(client, d, request, quote, hash);
    setProof(result); setNotice("The settlement matches the request and the solver’s signed quote.");
  }
  async function importReceipt(file: File) {
    const raw = await readHandoffFile(file);
    if (!raw || typeof raw !== "object" || !("request" in raw) || !("quote" in raw) ||
      !("transactionHash" in raw) || typeof raw.transactionHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw.transactionHash)) {
      throw Error("Choose the verification file downloaded with a confirmed settlement.");
    }
    const r = parseExternalRfq(raw.request, d), q = parseExternalQuote(raw.quote, r, d);
    if (!same(r.intent.vault, vault)) throw Error("Choose the vault named in this receipt.");
    const checked = await externalReceipt(client, d, r, q, raw.transactionHash as Hash);
    if (!mounted.current) return;
    reset(); setRequest(r); setOffers([q]); select(externalQuoteDigest(q, d)); setProof(checked);
    setNotice("Verified the signed terms, transaction, events and token transfers at the settlement block.");
  }
  const file = (label: string, fn: (f: File) => Promise<void>) =>
    <FileAction label={label} busy={busy} onFile={f => void run(() => fn(f))} />;
  const floor = reading?.minimumBuy;
  const alternative = quote && reading && offers.find(other =>
    !same(other.solver, quote.solver) && other.remainingSell === quote.remainingSell &&
    BigInt(other.expiresAt) > reading.now && BigInt(other.remainingSell) === reading.remainingSell);
  const difference = quote && alternative ? BigInt(quote.offeredBuy) - BigInt(alternative.offeredBuy) : undefined;
  return <section id="external-solvers" className={styles.desk} aria-label="External solver exchange">
    <header className={styles.heading}><div>
      <p className={styles.eyebrow}>Solver exchange · Vault {vaultName}</p>
      <h3 ref={exchangeHeading} tabIndex={-1}>{proof ? "The vault has its fill." : curator ? "Who will fill the remainder?" : "Quote the remainder."}</h3>
    </div><span className={styles.phase}>{proof ? "Mined" : award ? "Authorized" : offers.length ? "Quoted" : request ? "Open request" : "Request for quote"}</span></header>
    {!request && <div className={styles.start}>
      <p>{curator ? "Invite independent solvers to price the inventory above. Your first signature lets them quote. You authorize settlement after choosing an offer."
        : "Open a curator’s invitation to inspect the remaining inventory and offer the amount you will pay. Each offer is signed by its solver."}</p>
      <div className={styles.actions}>
        {curator && <button type="button" className={styles.primary} disabled={busy || !draft || !!blocked} onClick={() => run(issue)}>Sign request for quotes</button>}
        {invite && <button type="button" className={styles.primary} disabled={busy} onClick={() => run(openInvite)}>{curator ? "Reopen quote request" : "Open solver invitation"}</button>}
        {file("Import request", async f => openRequest(await readHandoffFile(f)))}
        {!curator && file("Import settlement packet", importPacket)}
      </div>
      <details className={styles.identity}><summary>Verify a completed settlement</summary>
        {file("Import verification file", importReceipt)}
      </details>
      {curator && blocked && <p className={styles.hint}>{blocked}</p>}
      {curator && !blocked && <p className={styles.hint}>The signed pricing request is shared with anyone holding the invitation. The relay collects their offers when available.</p>}
    </div>}
    {request && reading && !proof && <>
      <figure className={styles.ticket}>
        <figcaption><span>Live request</span><span>Chain {d.chainId} · {compact(request.intentDigest)}</span></figcaption>
        <strong>{amount(reading.remainingSell, sell)}</strong>
        <span>Remaining inventory for the solver</span>
        <dl><div><dt>Original sale</dt><dd>{amount(request.intent.sellAmount, sell)}</dd></div>
          <div><dt>Already sold through the pool</dt><dd>{amount(BigInt(request.intent.sellAmount) - reading.remainingSell, sell)}</dd></div>
          {floor !== undefined && <div><dt>RFQ minimum for the remainder</dt><dd>{amount(floor, buy)}</dd></div>}
          <div><dt>Intent deadline</dt><dd>{atTime(request.intent.deadline)}</dd></div>
        </dl>
      </figure>
      {curator && !award && <div className={styles.block}>
        {invitation ? <label>Solver invitation<input className={styles.url} readOnly value={invitation} onFocus={e => e.target.select()} /></label> :
          <p>This signature is too large for an inline invitation. Download the signed request and send it to each solver.</p>}
        <div className={styles.actions}>
          {invitation && <button type="button" onClick={() => run(async () => { await navigator.clipboard.writeText(invitation); setNotice("Invitation copied."); })} disabled={busy}>Copy invitation</button>}
          <button type="button" onClick={() => downloadHandoff("request", request)}>Download request</button>
        </div>
        {room && <p className={styles.hint}><a target="_blank" rel="noopener noreferrer" href={"/workspace?role=curator&vault=" + vaultName + "#invite=" + room}>Open this inbox in a new tab ↗</a></p>}
        <h4>Solver offers</h4>
        <p className={styles.hint}>{room ? "Refresh the shared inbox to see signed offers. You can also import a solver’s quote file." : "Send the invitation to a solver and import the signed quote file they return."}</p>
        <div className={styles.actions}>
          {room && <button type="button" disabled={busy} onClick={() => run(refresh)}>Refresh quotes</button>}
          {file("Import solver quote", async f => { const q = await checkedQuote(await readHandoffFile(f), request); addOffers([q]); setReading(await inspectExternalRfq(s, request)); setNotice("Solver signature verified. Select an offer to authorize it."); })}
        </div>
      </div>}
      {!curator && !award && <div className={styles.block}>
        <label>Payment for the remainder · {symbols[buy]}<input inputMode="decimal" value={payment} onChange={e => setPayment(e.target.value)} disabled={busy} /></label>
        <p className={styles.hint}>Offer the total payment for this remainder. Your bid lasts up to three minutes. You pay network costs and charge zero explicit fee. {room ? "The invite relay will send your signed offer to the curator." : "Return the signed quote file to the curator."}</p>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={busy || !payment} onClick={() => run(signQuote)}>Sign solver quote</button>
          <button type="button" disabled={busy} onClick={() => run(refresh)}>Refresh remainder</button>
          {quote && <button type="button" onClick={() => downloadHandoff("quote", quote)}>Download signed quote</button>}
        </div>
      </div>}
      {offers.length > 0 && <div className={styles.offers} role={curator ? "radiogroup" : undefined} aria-label="Signed solver offers">
        {offers.map(q => {
          const id = externalQuoteDigest(q, d);
          const stale = BigInt(q.remainingSell) !== reading.remainingSell || BigInt(q.expiresAt) <= reading.now;
          return <label key={id} className={styles.offer} data-selected={id === selected}>
            {curator && !award && <input type="radio" name={"offer-" + request.intentDigest} aria-label={"Select quote from " + q.solver} disabled={busy || stale} checked={id === selected} onChange={() => { select(id); setNotice(""); setError(""); }} />}
            <span><strong>{amount(q.offeredBuy, buy)}</strong><small>For {amount(q.remainingSell, sell)} · {stale ? "Refresh or request a new bid" : "Expires " + atTime(q.expiresAt)}</small><code>{q.solver}</code></span>
          </label>;
        })}
      </div>}
      {curator && quote && <div className={styles.block}>
        {!award ? <>
          {difference !== undefined && <p className={styles.comparison}>{difference === 0n
            ? "This offer matches the best bid from another solver in this inbox."
            : amount(difference > 0n ? difference : -difference, buy) + (difference > 0n ? " more" : " less") +
              " than the best bid from another solver in this inbox for the same inventory."}</p>}
          <p>Authorize this offer with two signatures. One records your choice. The other permits settlement within your original vault limits. Anyone holding that second signature can use it until the intent expires.</p>
          <button type="button" className={styles.primary} disabled={busy || !same(request.intent.vault, vault)} onClick={() => run(async () => {
            const a = await signExternalAward(s, request, quote);
            setAward(a); setNotice("Authorized. Deliver the private settlement packet to the selected solver.");
          })}>Authorize selected quote</button>
        </> : <>
          <h4>Private settlement packet</h4>
          <p>Send this executable authorization directly to <code>{quote.solver}</code> over your private channel. The wallet and bid expiry are checked by this desk. The clearinghouse enforces the original signed vault limits.</p>
          <button type="button" className={styles.primary} onClick={() => downloadHandoff("settlement-private", { request, quote, award })}>Download private settlement packet</button>
          <label>Settlement transaction hash<input value={settlementHash} placeholder="0x…" onChange={e => setHash(e.target.value.trim())} /></label>
          <button type="button" disabled={busy || !/^0x[0-9a-fA-F]{64}$/.test(settlementHash)} onClick={() => run(() => loadProof(settlementHash as Hash))}>Verify settlement</button>
        </>}
      </div>}
      {!curator && !award && <div className={styles.block}>{file("Import settlement packet", importPacket)}</div>}
      {!curator && award && quote && funding && <div className={styles.block}>
        <h4>Fund this settlement</h4>
        <p>Pay {amount(funding.required, buy)} to the vault. Wallet balance {amount(funding.balance, buy)}. Current allowance {amount(funding.allowance, buy)}.</p>
        <p className={styles.hint}>Another public fill before mining reduces the remaining inventory and your payment proportionally.</p>
        {funding.balance < funding.required && <p>Fund this solver wallet with {symbols[buy]} before executing.</p>}
        {submitted ? <><p>Submitted <code>{submitted}</code></p><button disabled={busy} onClick={() => run(async () => { const mined = await confirmedLP(client, submitted); await loadProof(mined.transactionHash); })}>Check settlement receipt</button></> :
          funding.allowance < funding.required ? <button type="button" className={styles.primary} disabled={busy || funding.balance < funding.required} onClick={() => run(async () => {
            const hash = await approveExternal(s, request, quote, award); onTransaction(hash); await confirmedLP(client, hash);
            setFunding(await externalFunding(s, request, quote, award)); setNotice("Exact payment approved.");
          })}>Approve exact payment</button> :
          <button type="button" className={styles.primary} disabled={busy || funding.balance < funding.required} onClick={() => run(async () => {
            const hash = await executeExternal(s, request, quote, award); setSubmitted(hash); onTransaction(hash);
            const mined = await confirmedLP(client, hash); setHash(mined.transactionHash); await loadProof(mined.transactionHash);
          })}>Simulate and settle</button>}
      </div>}
      <details className={styles.identity}><summary>Request identity and signed terms</summary>
        <p>Vault <code>{request.intent.vault}</code><br />Clearinghouse <code>{d.clearinghouse}</code><br />Intent <code>{request.intentDigest}</code></p>
        <pre>{JSON.stringify(request.intent, null, 2)}</pre>
      </details>
      <button type="button" disabled={busy} onClick={reset}>Close request</button>
    </>}
    {proof && request && quote && <div className={styles.receipt} role="status">
        <h4>Settlement confirmed</h4>
        <p><strong>{amount(proof.paidBuy, buy)}</strong> paid by solver <code>{compact(quote.solver)}</code> for {amount(proof.remainingSell, sell)}.</p>
        <p>Public swaps supplied {amount(proof.flowBuy, buy)}. The vault received {amount(BigInt(proof.flowBuy) + BigInt(proof.paidBuy), buy)} in total.</p>
        {proof.quoteExpiredAtInclusion && <p>Mined after the offchain quote expired.</p>}
        <details><summary>Solver and signed quote</summary><p>Solver <code>{quote.solver}</code></p><p>Quote <code>{externalQuoteDigest(quote, d)}</code></p></details>
        <p>Block {proof.blockNumber} · <code>{proof.hash}</code></p>
        <button type="button" disabled={busy} onClick={() => run(async () => { await navigator.clipboard.writeText(proof.hash); setNotice("Settlement hash copied."); })}>Copy receipt hash</button>
        <button type="button" onClick={() => downloadHandoff("verified-settlement", { request, quote, transactionHash: proof.hash })}>Download verification file</button>
        <button type="button" onClick={reset}>Close receipt</button>
      </div>}
    <p className={styles.hint}><Link href="/replay/solver">Watch the two-solver rehearsal →</Link>
      {!curator && <> · <a href="/solver-integration.md">Connect a quoting service</a></>}</p>
    {busy && <p role="status">Checking the request. Review any prompt in your wallet.</p>}
    {error && <p className={styles.err} role="alert">{error}</p>}
    {notice && <p className={styles.notice} role="status">{notice}</p>}
  </section>;
}
