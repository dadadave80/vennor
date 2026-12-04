"use client";
import Link from "next/link";
import { curatorFlowError, solverFlowError, solverText } from "@/lib/curator";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { type Address, bytesToHex, erc20Abi, type Hash, type Hex, isHash } from "viem";
import {
  externalQuoteDigest, hashFlowIntent, parseExternalAward, parseExternalQuote, parseExternalRfq, verifyExternalQuote,
  type ExternalAward, type ExternalQuote, type ExternalRfq, type Intent,
  isKeeperRecipe,
} from "@vennor/sdk";
import { currentDeployment, walletMessage, type JourneyProps } from "../lib/client";
import { txUrl } from "../lib/chain";
import { awardClaimMessage, closedRooms, openRequests, type OpenRequest, timeLeft } from "../lib/curator";
import { formatAmount, fullAmount } from "../lib/format";
import { tokenLabel } from "../lib/labels";
import { amountAtoms, confirmedLP } from "../lib/lp";
import { capabilities } from "../lib/workspace-roles";
import { awardTiming, keeperHold, type OpenOrder, openOrder, quoteExpiry } from "../lib/keeper-order";
import type { PairSnapshot } from "../lib/pair-observer";
import {
  approveExternal, executeExternal, externalFunding, externalReceipt, findExternalSettlement, inspectExternalRfq,
  signExternalAward, signExternalQuote, signExternalRfq,
} from "../lib/external-solver";
import { downloadHandoff, inviteId, readHandoffFile, readSolverInvitation, solverInvitation } from "../lib/solver-handoff";
import { Address as AddressChip, mono0x } from "./address";
import { FaucetButton } from "./faucet-button";
import { GasNotice } from "./gas-notice";
import { usePair } from "./pair-store";
import { ExplorerContext, TxStatus } from "./tx-status";
import { useVisibleInterval } from "./use-visible-interval";
import styles from "./external-solver.module.css";

type Props = JourneyProps & {
  role: "curator" | "solver"; symbols: string[]; draft?: Intent; blocked?: string | null;
  /** Sees every failed action, so the panel around the desk can point at its own fix. */
  onError?: (error: unknown) => void;
  /** Another step in the panel is the next action, so this desk's buttons drop their primary emphasis. */
  secondary?: boolean;
  /** The curator reopened a request from an invite link: the panel's terms form follows its signed intent. */
  onReopen?: (intent: Intent) => void;
  faucet?: Address;
};
type Reading = Awaited<ReturnType<typeof inspectExternalRfq>>;
type Funding = Awaited<ReturnType<typeof externalFunding>>;
type Proof = Awaited<ReturnType<typeof externalReceipt>>;
type Action = { id: string; phase: "checking" | "wallet" | "confirming" | "done" | "error"; hash?: Hash; error?: unknown; success?: string };
type Listing = { relay: boolean; rows: OpenRequest[]; at: number };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const compact = (a: string) => a.slice(0, 8) + "…" + a.slice(-6);
function atTime(value: string) {
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().replace("T", " ").slice(0, 16) + " UTC" : value + " (Unix seconds)";
}
const pendingLabels = { checking: "Checking…", wallet: "Confirm in wallet…", confirming: "Waiting for confirmation…" } as const;
const relay = "/api/solver-rfqs";
const expiredRequest = solverText.expired;
async function exchange(path: string, body?: ExternalRfq | ExternalQuote | ExternalAward, createKey?: string, claim?: Hex, listed = false) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET", credentials: "omit", cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(15000),
    ...(claim && { headers: { "X-Vennor-Award-Claim": claim } }),
    ...(body ? { headers: { "Content-Type": "application/json", ...(createKey && { "X-Vennor-Create-Key": createKey }), ...(listed && { "X-Vennor-Public": "1" }) }, body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const reason: unknown = await res.json().then((b: { error?: unknown } | null) => b?.error, () => undefined);
    if (res.status === 410) throw Error(expiredRequest);
    if (typeof reason === "string" && reason) throw Error("The relay rejected this: " + reason);
    throw Error(res.status === 429 ? "The relay is busy. Try again shortly." : "The relay could not deliver this request.");
  }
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
  const { account, client, deployment: d, vault, role, symbols, draft, blocked, onTransaction, secondary, faucet } = s;
  const primary = secondary ? undefined : styles.primary;
  const [listPublicly, setListPublicly] = useState(true);
  const [buyBalance, setBuyBalance] = useState<bigint>();
  const [solverBalances, setSolverBalances] = useState<Record<string, bigint>>({});
  const curator = role === "curator";
  const vaultName = same(vault, d.vaults[0].vault) ? "A" : "B";
  const [request, setRequest] = useState<ExternalRfq>();
  const [reading, setReading] = useState<Reading>();
  const [room, setRoom] = useState("");
  const [publicRoom, setPublicRoom] = useState(false);
  const publisherKey = useRef("");
  const [invitation, setInvitation] = useState("");
  const [offers, setOffers] = useState<ExternalQuote[]>([]);
  const [selected, select] = useState<Hash>();
  const [award, setAward] = useState<ExternalAward>();
  const [funding, setFunding] = useState<Funding>();
  const [approval, setApproval] = useState<Hash>();
  const [payment, setPayment] = useState("");
  const [proof, setProof] = useState<Proof>();
  const [settlementHash, setHash] = useState("");
  const [submitted, setSubmitted] = useState<Hash>();
  const [listing, setListing] = useState<Listing>();
  const [roomAwardedTo, setRoomAwardedTo] = useState<string>();
  /** The relay marked the open room expired: its award, if any, can no longer be used. */
  const [roomExpired, setRoomExpired] = useState(false);
  const [action, setActionState] = useState<Action>();
  const active = useRef(false), mounted = useRef(true), current = useRef<Action>(undefined);
  /** The chain head when the curator authorized, where the search for the solver's settlement starts. */
  const awardFrom = useRef<bigint>(undefined);
  const busy = !!action && action.phase !== "done" && action.phase !== "error";
  // A notice shows under the buttons of the action that produced it; one with no action shows at the end.
  const [notice, setNoticeState] = useState({ id: "", text: "" }), [error, setError] = useState("");
  const setNotice = (text: string) => setNoticeState({ id: text ? current.current?.id ?? "" : "", text });
  const [replacing, setReplacing] = useState(false);
  const [faucetStatus, setFaucetStatus] = useState<{ cooling: boolean; blocked: boolean; wait?: string }>();
  const quote = offers.find(q => externalQuoteDigest(q, d) === selected);
  const sell = request?.intent.sellToken0 === false ? 1 : 0, buy = sell === 0 ? 1 : 0;
  const amount = (n: bigint | string, index: number) => formatAmount(BigInt(n), d.decimals[index], 6) + " " + tokenLabel(symbols, index as 0 | 1);
  const exact = (n: bigint | string, index: number) => fullAmount(BigInt(n), d.decimals[index]) + " " + tokenLabel(symbols, index as 0 | 1);
  const [invite, setInvite] = useState<ReturnType<typeof readSolverInvitation>>();
  const exchangeHeading = useRef<HTMLHeadingElement>(null);
  const explorer = useContext(ExplorerContext);
  const { snapshot } = usePair("trading");
  /** The chain head's time, polled while a loaded award waits for its payment. */
  const [headTime, setHeadTime] = useState(0);
  /** Chain time, never the wall clock: the latest of the request read, the polled pair snapshot and the polled head. */
  const chainNow = BigInt(Math.max(Number(reading?.now ?? 0n), snapshot?.timestamp ?? 0, headTime));
  const requestOver = !!request && BigInt(request.intent.deadline) < chainNow;
  /** A loaded award whose request passed its deadline before this solver settled: it can no longer be used. */
  const awardOver = !curator && !!award && requestOver && !submitted && !proof;
  const solverCapability = capabilities(snapshot, {
    pair: "trading",
    hasFaucet: false,
    hasCohort: false,
    hasKeeper: snapshot?.keeper !== undefined,
    keeperHealthy: snapshot?.keeper?.healthy,
  }).solver;
  function setAction(next?: Action) {
    current.current = next;
    if (mounted.current) setActionState(next);
  }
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
  /** One action at a time. prompt marks actions that open the wallet. */
  async function run(id: string, work: () => Promise<unknown>, prompt = false) {
    if (active.current) return;
    active.current = true;
    setError(""); setNotice("");
    setAction({ id, phase: prompt ? "wallet" : "checking" });
    try {
      await work();
      const last = current.current;
      setAction(last?.hash ? { id, phase: "done", hash: last.hash, success: last.success } : undefined);
    }
    catch (e) {
      const shown = curator ? curatorFlowError(e) : solverFlowError(e, {
        won: id === "claim" || !!award || (!!winner && same(winner, account)),
        early: !!request && BigInt(request.intent.validAfter) > chainNow,
      });
      setAction({ id, phase: "error", error: shown, hash: current.current?.hash }); s.onError?.(e);
    }
    finally { active.current = false; }
  }
  const label = (id: string, text: string) =>
    action?.id === id && action.phase !== "done" && action.phase !== "error" ? pendingLabels[action.phase] : text;
  const placed = { notice: false };
  const status = (id: string) => {
    const here = !!notice.text && notice.id === id && !placed.notice;
    if (here) placed.notice = true;
    return <>
      {action?.id === id && (action.phase === "checking"
        ? <p className="tx-status" role="status">Checking…</p>
        : <TxStatus phase={action.phase} hash={action.hash} error={action.error} success={action.success} gas={{ account, client }} />)}
      {here && <p className={styles.notice} role="status">{notice.text}</p>}
    </>;
  };
  async function confirmed(hash: Hash, success: string, name: string) {
    onTransaction(hash, name);
    const id = current.current?.id ?? "";
    setAction({ id, phase: "confirming", hash });
    const mined = await confirmedLP(client, hash);
    setAction({ id, phase: "confirming", hash, success });
    return mined;
  }
  function reset() {
    setRequest(undefined); setReading(undefined); setOffers([]); select(undefined); setAward(undefined);
    setFunding(undefined); setRoom(""); setPublicRoom(false); setProof(undefined); setPayment(""); setHash(""); setSubmitted(undefined);
    setApproval(undefined); setRoomAwardedTo(undefined); setRoomExpired(false); setInvitation(""); setInvite(undefined); setNotice(""); setError(""); setReplacing(false);
  }
  async function openRequest(input: unknown, roomId = "", listed = false) {
    const r = parseExternalRfq(input, d);
    if (!same(r.intent.vault, vault)) {
      const which = d.vaults.findIndex(v => same(v.vault, r.intent.vault));
      throw Error(which >= 0 ? "Choose Vault " + (which === 0 ? "A" : "B") + " to open this request." : "This request belongs to another deployment.");
    }
    const live = await inspectExternalRfq(s, r);
    if (!mounted.current) return;
    reset();
    setRequest(r); setReading(live); setRoom(roomId); setPublicRoom(listed);
    setInvitation(solverInvitation(location.origin, vaultName, r, roomId));
    return r;
  }
  /** Moves an awarded solver straight to funding: the award must select this account's own quote. */
  async function settleAward(r: ExternalRfq, q: ExternalQuote, rawAward: unknown, roomId = "", listed = false) {
    const a = parseExternalAward(rawAward, r, q, d);
    if (!same(q.solver, account)) throw Error("Connect the solver wallet named in the selected quote.");
    const [live, balance] = await Promise.all([inspectExternalRfq(s, r), externalFunding(s, r, q, a)]);
    if (!mounted.current) return;
    reset(); setRequest(r); setRoom(roomId); setPublicRoom(listed); setOffers([q]); select(externalQuoteDigest(q, d));
    setReading(live); setAward(a); setFunding(balance);
    const byKeeper = listed && !!listing?.rows.find(row => row.id === roomId)?.keeper;
    setNotice("Award verified: the " + (byKeeper ? "keeper" : "curator") + " authorized your quote. Approve the exact payment, then settle.");
  }
  /** The room's award for this account, if the curator or keeper has posted one. */
  function awardedQuote(roomData: { request?: unknown; quotes?: unknown; award?: { quoteDigest?: unknown } }) {
    if (!roomData.award || !Array.isArray(roomData.quotes)) return;
    const r = parseExternalRfq(roomData.request, d);
    for (const raw of roomData.quotes) {
      try {
        const q = parseExternalQuote(raw, r, d);
        if (externalQuoteDigest(q, d) === roomData.award.quoteDigest && same(q.solver, account)) return { r, q };
      } catch { /* A malformed or foreign quote cannot be this account's award. */ }
    }
  }
  /** The relay returns an award only to its solver, proven by a gas-free signature over the room id. */
  async function claimAward(id: string, listed: boolean, plain?: { request?: unknown; expired?: unknown }) {
    try {
      await liveAward(plain ?? await exchange(relay + "/" + id));
    } catch (e) {
      const shown = solverFlowError(e, { won: true });
      if (shown instanceof Error && shown.message === solverText.awardExpired && mounted.current) setRoomExpired(true);
      throw shown;
    }
    const signature = await s.wallet.signMessage({ account, message: awardClaimMessage(id) });
    const roomData = await exchange(relay + "/" + id, undefined, undefined, signature);
    if (roomData.expired) throw Error(expiredRequest);
    const won = awardedQuote(roomData);
    if (!won) throw Error("The relay returned no award for this wallet.");
    await settleAward(won.r, won.q, roomData.award, id, listed);
  }
  /** The quotes a room holds from the solver it was awarded to: the plain read names the winner, not its quote. */
  function awardedQuotes(roomData: { quotes?: unknown; awardedTo?: unknown }, r: ExternalRfq) {
    const winner = roomData.awardedTo;
    if (typeof winner !== "string" || !Array.isArray(roomData.quotes)) return [];
    return roomData.quotes.flatMap(raw => {
      try { const q = parseExternalQuote(raw, r, d); return same(q.solver, winner) ? [q] : []; } catch { return []; }
    });
  }
  /** The first of these quotes that settled the request since fromBlock (at most the last 1,000 blocks). */
  async function settlementOf(r: ExternalRfq, quotes: ExternalQuote[], fromBlock: bigint) {
    for (const q of quotes) {
      const hash = await findExternalSettlement(client, d, r, q, fromBlock);
      if (hash) return { q, hash };
    }
  }
  /** Verifies a found settlement and switches the desk to its receipt, from any tab or after a reload. */
  async function showSettlement(r: ExternalRfq, q: ExternalQuote, hash: Hash, roomId: string) {
    const checked = await externalReceipt(client, d, r, q, hash);
    if (!mounted.current) return;
    reset(); setRequest(r); setRoom(roomId); setOffers([q]); select(externalQuoteDigest(q, d)); setHash(hash); setProof(checked);
    setNotice(curator
      ? "The solver settled your request. Its settlement matches the request and the signed quote."
      : "You settled this request. Your settlement matches the request and your signed quote.");
  }
  /** An award is usable only while its request is live: refuse before asking the solver for any signature. */
  async function liveAward(roomData: { request?: unknown; expired?: unknown }) {
    if (roomData.expired) throw Error(solverText.awardExpired);
    const r = parseExternalRfq(roomData.request, d);
    const head = await client.getBlock({ blockTag: "latest" });
    if (BigInt(r.intent.deadline) < head.timestamp) throw Error(solverText.awardExpired);
    // The same checks settleAward repeats after the signature: a filled, replaced or out-of-band request fails here first.
    await inspectExternalRfq(s, r);
  }
  async function openRoom(id: string, listed: boolean) {
    const roomData = await exchange(relay + "/" + id);
    if (!curator) {
      // An expired room stays readable for a while once awarded, so its solver and curator can find the settlement.
      const mine = typeof roomData.awardedTo === "string" && same(roomData.awardedTo, account);
      if (mine) {
        const r = (() => { try { return parseExternalRfq(roomData.request, d); } catch { return undefined; } })();
        const found = r && same(r.intent.vault, vault) ? await settlementOf(r, awardedQuotes(roomData, r), 0n).catch(() => undefined) : undefined;
        if (r && found) return void await showSettlement(r, found.q, found.hash, id);
        await claimAward(id, listed, roomData);
        return;
      }
      if (roomData.expired) throw Error(expiredRequest);
      return openRequest(roomData.request, id, listed);
    } else {
      try {
        if (roomData.expired) throw Error(expiredRequest);
        return await openRequest(roomData.request, id, listed);
      } catch (e) {
        // A consumed nonce or an expired room may mean the awarded solver settled it: show that receipt instead.
        const r = (() => { try { return parseExternalRfq(roomData.request, d); } catch { return undefined; } })();
        const found = r && same(r.intent.vault, vault) ? await settlementOf(r, awardedQuotes(roomData, r), 0n).catch(() => undefined) : undefined;
        if (!r || !found) throw e;
        await showSettlement(r, found.q, found.hash, id);
      }
    }
  }
  async function openInvite() {
    if (!invite) return;
    try {
      const r = "room" in invite ? await openRoom(invite.room, false) : await openRequest(invite.request);
      if (curator && r) s.onReopen?.(r.intent);
    } catch (e) {
      if (curator && e instanceof Error && e.message === expiredRequest) throw Error(expiredRequest + " Sign a new request for quotes.");
      throw e;
    }
  }
  async function issue() {
    if (!draft || blocked) throw Error(blocked || "Choose the curator’s terms first.");
    const r = await signExternalRfq(s, draft);
    let id = "", relayNote = "";
    const available = await exchange(relay).then((b: { available?: unknown }) => b.available === true, () => false);
    if (!available) relayNote = "The request relay isn't configured on this deployment.";
    else {
      try {
        publisherKey.current ||= bytesToHex(crypto.getRandomValues(new Uint8Array(32))).slice(2);
        const created = await exchange(relay, r, publisherKey.current, undefined, listPublicly);
        if (typeof created.id === "string" && inviteId.test(created.id)) id = created.id;
        else relayNote = "The relay returned no invitation.";
      } catch (e) { relayNote = walletMessage(e); }
    }
    await openRequest(r, id, !!id && listPublicly);
    if (!mounted.current) return;
    setNotice(id ? (listPublicly
      ? "Request listed publicly: any solver sees it under Open requests. Signed offers arrive in this desk."
      : "Invite ready. Signed offers can be delivered to this desk.") :
      relayNote + " Portable request ready. Ask each solver to return its signed quote file.");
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
    const expiry = quoteExpiry(keeperRun ? "keeper" : isPublic ? "public" : "invite", fresh.now, BigInt(request.intent.deadline));
    const q = await signExternalQuote(s, request, amountAtoms(payment, d.decimals[buy]), expiry, fresh.remainingSell);
    addOffers([q]); select(externalQuoteDigest(q, d)); setReplacing(false);
    if (room) {
      try {
        await exchange(relay + "/" + room, q);
        void loadOpen();
        setNotice(isPublic
          ? "Signed quote delivered. Keep this tab open: if your quote wins, the desk moves to the exact payment."
          : "Signed quote delivered to the curator.");
      } catch (e) {
        setNotice("Quote signed, but it was not delivered. " + walletMessage(e) + " Download the quote and send it to the curator.");
      }
      return;
    }
    setNotice("Quote signed. Download it and send it to the curator.");
  }
  async function importPacket(file: File) {
    const raw = await readHandoffFile(file);
    if (!raw || typeof raw !== "object" || !("request" in raw) || !("quote" in raw) || !("award" in raw)) throw Error("Choose the private settlement packet supplied by the curator.");
    const r = parseExternalRfq(raw.request, d);
    if (!same(r.intent.vault, vault)) throw Error("Choose the vault named in the settlement packet.");
    await settleAward(r, parseExternalQuote(raw.quote, r, d), raw.award);
  }
  async function loadProof(hash: Hex) {
    if (!request || !quote) return;
    const result = await externalReceipt(client, d, request, quote, hash);
    setProof(result); setNotice("The settlement matches the request and the solver’s signed quote.");
  }
  async function importReceipt(file: File) {
    const raw = await readHandoffFile(file);
    if (!raw || typeof raw !== "object" || !("request" in raw) || !("quote" in raw) ||
      !("transactionHash" in raw) || typeof raw.transactionHash !== "string" || !isHash(raw.transactionHash)) {
      throw Error("Choose the verification file downloaded with a confirmed settlement.");
    }
    const r = parseExternalRfq(raw.request, d), q = parseExternalQuote(raw.quote, r, d);
    if (!same(r.intent.vault, vault)) throw Error("Choose the vault named in this receipt.");
    const checked = await externalReceipt(client, d, r, q, raw.transactionHash);
    if (!mounted.current) return;
    reset(); setRequest(r); setOffers([q]); select(externalQuoteDigest(q, d)); setProof(checked);
    setNotice("Verified the signed terms, transaction, events and token transfers at the settlement block.");
  }
  const loadOpen = useCallback(async () => {
    try {
      const res = await fetch(relay + "?open=1", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15000) });
      const body: unknown = await res.json().catch(() => null);
      if (!mounted.current) return;
      const off = !res.ok || (!!body && typeof body === "object" && "available" in body && body.available === false);
      const rows = off ? [] : openRequests(body);
      const settled = await closedRooms(client, d.clearinghouse, rows);
      if (!mounted.current) return;
      setListing({ relay: !off, rows: rows.filter(r => !settled.has(r.id)), at: Date.now() });
    } catch { /* Keep the last listing; the next poll retries. */ }
  }, [client, d.clearinghouse]);
  useEffect(() => { if (!curator) void loadOpen(); }, [curator, loadOpen]);
  const buyToken = d.currencies[request?.intent.sellToken0 === false ? 0 : 1];
  const readBuyBalance = useCallback(async () => {
    if (curator) return;
    try {
      const value = await client.readContract({ address: buyToken, abi: erc20Abi, functionName: "balanceOf", args: [account] });
      if (mounted.current) setBuyBalance(value);
    } catch { /* The quote form simply omits the balance. */ }
  }, [client, buyToken, account, curator]);
  useEffect(() => { void readBuyBalance(); }, [readBuyBalance, reading]);
  const offerSolvers = offers.map(q => q.solver).join(",");
  useEffect(() => {
    if (!curator || !offerSolvers) return;
    let live = true;
    Promise.all(offerSolvers.split(",").map(async solver => [solver.toLowerCase(),
      await client.readContract({ address: buyToken, abi: erc20Abi, functionName: "balanceOf", args: [solver as Address] })] as const))
      .then(rows => { if (live) setSolverBalances(Object.fromEntries(rows)); }, () => undefined);
    return () => { live = false; };
  }, [curator, offerSolvers, client, buyToken]);
  const isPublic = publicRoom || (!!room && !!listing?.rows.some(r => r.id === room));
  const myQuote = !curator && room && !award && offers.some(q => same(q.solver, account));
  const winner = roomAwardedTo ?? listing?.rows.find(r => r.id === room)?.awardedTo;
  const won = !curator && !!room && !award && !!winner && same(winner, account);
  useVisibleInterval(() => {
    if (curator) return;
    void loadOpen();
    if (!myQuote || active.current) return;
    // Quietly poll the room this account quoted, so the desk can say when the award lands.
    exchange(relay + "/" + room).then(roomData => {
      if (!mounted.current) return;
      if (typeof roomData.awardedTo === "string") setRoomAwardedTo(roomData.awardedTo);
      if (roomData.expired) setRoomExpired(true);
    }, (e: unknown) => {
      if (mounted.current && e instanceof Error && e.message === expiredRequest) setRoomExpired(true);
    });
  }, 15_000);
  // Any shown request, whichever tab authorized it: learn the award from the relay, watch the vault the same way the
  // solver desk does, then load the settled receipt on its own.
  const closedSeen = useRef(false);
  useVisibleInterval(() => {
    if (!curator || proof || !request || active.current) return;
    const r = request, roomId = room, mine = award && quote ? [quote] : [];
    const row = { id: roomId || r.intentDigest, vault: r.intent.vault, sellToken0: r.intent.sellToken0,
      sellAmount: BigInt(r.intent.sellAmount), expires: 0, bids: 0, nonce: BigInt(r.intent.nonce),
      flowId: hashFlowIntent(r.intent, d.domain) };
    void (async () => {
      let awarded = mine;
      if (!award && roomId) {
        const roomData = await exchange(relay + "/" + roomId).catch(() => undefined);
        if (typeof roomData?.awardedTo !== "string") return;
        if (mounted.current) setRoomAwardedTo(roomData.awardedTo);
        awarded = awardedQuotes(roomData, r);
      }
      if (!awarded.length) return;
      const closed = await closedRooms(client, d.clearinghouse, [row]);
      if (!closed.has(row.id) || !mounted.current) return;
      // The tab that authorized searches from that block; any other tab searches the whole lookback.
      const found = await settlementOf(r, awarded, award ? awardFrom.current ?? 0n : 0n);
      if (!mounted.current || active.current) return;
      if (!found) {
        if (award && !closedSeen.current) setNotice("The request has closed onchain. If the solver settled it, paste the settlement transaction hash to verify it.");
        closedSeen.current = true;
        return;
      }
      await run("verify", () => showSettlement(r, found.q, found.hash, roomId));
    })().catch(() => undefined);
  }, 10_000);
  const file = (id: string, label: string, fn: (f: File) => Promise<void>) =>
    <FileAction label={label} busy={busy} onFile={f => void run(id, () => fn(f))} />;
  const floor = reading?.minimumBuy;
  const alternative = quote && reading && offers.find(other =>
    !same(other.solver, quote.solver) && other.remainingSell === quote.remainingSell &&
    BigInt(other.expiresAt) > reading.now && BigInt(other.remainingSell) === reading.remainingSell);
  const difference = quote && alternative ? BigInt(quote.offeredBuy) - BigInt(alternative.offeredBuy) : undefined;
  const badSettlementHash = settlementHash !== "" && !isHash(settlementHash);
  const paymentAtoms = (() => { try { return payment ? amountAtoms(payment, d.decimals[buy]) : undefined; } catch { return undefined; } })();
  const short = !curator && paymentAtoms !== undefined && buyBalance !== undefined && paymentAtoms > buyBalance;
  const rowVault = (row: OpenRequest) => {
    const i = d.vaults.findIndex(v => same(v.vault, row.vault));
    return i < 0 ? undefined : i === 0 ? "A" : "B";
  };
  const listed = listing?.rows.filter(rowVault) ?? [];
  const keeperDown = snapshot?.keeper?.healthy === false;
  const hold = snapshot ? keeperHold(snapshot) : null;
  // A curator who opens the solver link of their own request belongs in the curator inbox, which shows its offers and receipt.
  const inviteVault = (() => {
    if (!invite) return undefined;
    if ("room" in invite) return vault;
    const raw = (invite.request as { intent?: { vault?: unknown } } | null)?.intent?.vault;
    return typeof raw === "string" ? raw : undefined;
  })();
  const ownRequest = !curator && !!inviteVault && d.vaults.some(v => same(v.vault, inviteVault) && same(v.curator, account));
  const ownInbox = ownRequest ? "/workspace?role=curator&vault=" + (same(inviteVault!, d.vaults[0].vault) ? "A" : "B") +
    (typeof window === "undefined" ? "" : window.location.hash) : "";
  const timing = keeperDown ? "The keeper is offline right now, so no award is made until it is back." : awardTiming;
  // Only rooms posted with the keeper's recipe wait for the keeper; any other public room is awarded by its curator.
  const listedRoom = listing?.rows.find(r => r.id === room);
  const keeperRun = isPublic && (listedRoom ? !!listedRoom.keeper
    : !!snapshot?.keeper && !!request && d.vaults.some(v => same(v.vault, request.intent.vault) && same(v.curator, snapshot.keeper!.address)) && isKeeperRecipe(request.intent));
  const awardWait = keeperRun ? timing : "The curator chooses an offer. This desk checks every 15 seconds.";
  const below = !curator && paymentAtoms !== undefined && floor !== undefined && paymentAtoms < floor;
  const cannotCover = !curator && floor !== undefined && buyBalance !== undefined && buyBalance < floor;
  // The bid this account signed last (it stays selected), else any earlier one of its bids.
  const myBid = !curator && !award
    ? (quote && same(quote.solver, account) ? quote : offers.find(q => same(q.solver, account)))
    : undefined;
  useEffect(() => { if (won) setNoticeState({ id: "", text: "" }); }, [won]);
  // The "Award verified" notice and any approval error belong to a usable award only.
  useEffect(() => { if (awardOver) setNoticeState({ id: "", text: "" }); }, [awardOver]);
  useVisibleInterval(() => {
    if (curator || !award || submitted || proof) return;
    client.getBlock({ blockTag: "latest" })
      .then(b => { if (mounted.current) setHeadTime(t => Math.max(t, Number(b.timestamp))); }, () => undefined);
  }, 5_000);
  /** Time left on a listed request: its signed deadline against chain time, else the relay's wall-clock expiry. */
  const rowLeft = (row: OpenRequest, at: number) =>
    row.deadline !== undefined && chainNow > 0n ? timeLeft(Number(row.deadline), Number(chainNow)) : timeLeft(row.expires, Math.floor(at / 1000));
  const openList = !curator && <div className={styles.block}>
    <h4>Open requests</h4>
    <p className={styles.hint}>Public rebalance requests anyone can quote, with no invitation needed.{listed.some(r => r.keeper) && " " + timing}</p>
    {!listing ? <p role="status" className={styles.hint}>Loading open requests…</p>
      : !listing.relay ? <p className={styles.hint}>The request relay isn't configured on this deployment. Open a curator’s invitation or import a request file instead.</p>
      : listed.length === 0 ? <p className={styles.hint}>
        {hold
          ? "No open requests right now: " + hold.tag + "."
          : solverCapability.actionable
          ? "No open requests right now. The keeper opens one while a rebalance order rests in the pool. This list refreshes every 15 seconds."
          : "No open requests right now."}
      </p>
      : <ul className={styles.requests}>
        {listed.map(row => {
          const name = rowVault(row)!, sold = row.sellToken0 ? 0 : 1, mine = row.awardedTo && same(row.awardedTo, account);
          const over = row.deadline !== undefined && row.deadline < chainNow;
          const stuck = stuckOrder(snapshot, d.vaults.map(v => v.vault), row);
          const id = "room-" + row.id, here = name === vaultName, isOpen = row.id === room;
          return <li key={row.id} className={styles.offer} data-selected={isOpen}>
            <span>
              <strong>Sell {formatAmount(row.sellAmount, d.decimals[sold])} {tokenLabel(symbols, sold)} for {tokenLabel(symbols, sold === 0 ? 1 : 0)}</strong>
              <small>Vault {name} · {row.keeper ? "keeper request" : "curator request"} · {rowLeft(row, listing.at)} · {row.bids} {row.bids === 1 ? "bid" : "bids"}</small>
              {row.awardedTo && <small>Awarded to <AddressChip value={row.awardedTo} /></small>}
            </span>
            {over ? <small>{mine ? "Expired before you settled" : "Expired"}</small>
              : stuck ? <small>{stuck.line}</small>
              : !here ? (!row.awardedTo || mine) && <a href={"/workspace?role=solver&vault=" + name + "#invite=" + row.id}>Open on Vault {name}</a>
              : mine ? !isOpen && <button type="button" className={styles.primary} disabled={busy} onClick={() => run(id, () => openRoom(row.id, true), true)}>{label(id, "Settle your award")}</button>
              : !row.awardedTo && <button type="button" disabled={busy || isOpen} onClick={() => run(id, () => openRoom(row.id, true))}>{label(id, isOpen ? "Open below" : "Quote this")}</button>}
            {status(id)}
          </li>;
        })}
      </ul>}
  </div>;
  const needsFaucet = !!faucet && (short || cannotCover || buyBalance === 0n);
  const showsFaucet = request && reading && !proof && !curator && !award && needsFaucet;
  return <section id="external-solvers" className={styles.desk} aria-label="External solver exchange">
    {!curator && !showsFaucet && <GasNotice account={account} client={client} />}
    <header className={styles.heading}><div>
      <p className={styles.eyebrow}>Solver exchange · Vault {vaultName}</p>
      <h3 ref={exchangeHeading} tabIndex={-1}>{proof ? "The vault has its fill." : curator ? "Who will fill the remainder?" : "Quote the remainder."}</h3>
    </div><span className={styles.phase}>{proof ? "Mined" : awardOver ? "Expired" : award || (curator && roomAwardedTo) ? "Authorized" : won ? "Awarded" : offers.length ? "Quoted" : request ? "Open request" : "Request for quote"}</span></header>
    {openList}
    {!request && <div className={styles.start}>
      <p>{curator ? "Invite independent solvers to price the inventory above. Your first signature lets them quote. You authorize settlement after choosing an offer."
        : ownRequest ? "This invitation is for a request you signed as the vault’s curator. Its offers, award and settlement receipt are in your curator inbox."
        : "Or open a curator’s invitation to inspect the remaining inventory and offer the amount you will pay. Each offer is signed by its solver."}</p>
      <div className={styles.actions}>
        {curator && <button type="button" className={primary} disabled={busy || !draft || !!blocked} onClick={() => run("issue", issue, true)}>{label("issue", "Sign request for quotes")}</button>}
        {ownRequest && <a className={styles.primary} href={ownInbox}>Open your curator inbox</a>}
        {invite && <button type="button" className={ownRequest ? undefined : styles.primary} disabled={busy} onClick={() => run("invite", openInvite)}>{label("invite", curator ? "Reopen quote request" : "Open solver invitation")}</button>}
        {file("import-request", "Import request", async f => { await openRequest(await readHandoffFile(f)); })}
        {!curator && file("import-packet", "Import settlement packet", importPacket)}
      </div>
      {status("issue")}{status("invite")}{status("import-request")}{status("import-packet")}
      <details className={styles.identity}><summary>Verify a completed settlement</summary>
        {file("import-receipt", "Import verification file", importReceipt)}
        {status("import-receipt")}
      </details>
      {curator && <label className={styles.check}><input type="checkbox" checked={listPublicly} disabled={busy} onChange={e => setListPublicly(e.target.checked)} /> List publicly</label>}
      {curator && blocked && <p className={styles.hint}>{blocked}</p>}
      {curator && <p className={styles.hint}>{listPublicly
        ? "Any solver will see this request under Open requests and can quote without an invitation. You still choose which offer to authorize."
        : "The signed pricing request is shared only with solvers holding the invitation. The relay collects their offers when available."}</p>}
    </div>}
    {request && reading && !proof && <>
      <figure className={styles.ticket}>
        <figcaption><span>Live request</span><span>Chain {d.chainId} · <code title={request.intentDigest}>{compact(request.intentDigest)}</code></span></figcaption>
        <strong>{amount(reading.remainingSell, sell)}</strong>
        <span>Remaining inventory for the solver</span>
        <dl><div><dt>Original sale</dt><dd>{amount(request.intent.sellAmount, sell)}</dd></div>
          <div><dt>Already sold through the pool</dt><dd>{amount(BigInt(request.intent.sellAmount) - reading.remainingSell, sell)}</dd></div>
          {floor !== undefined && <div><dt>Lowest payment the {keeperRun ? "keeper" : "curator"} accepts</dt><dd title={exact(floor, buy)}>{amount(floor, buy)}</dd></div>}
          <div><dt>Request expires</dt><dd>{atTime(request.intent.deadline)}</dd></div>
        </dl>
      </figure>
      {curator && !award && <div className={styles.block}>
        {invitation ? <label>Solver invitation<input className={styles.url} readOnly value={invitation} onFocus={e => e.target.select()} /></label> :
          <p>This signature is too large for an inline invitation. Download the signed request and send it to each solver.</p>}
        <div className={styles.actions}>
          {invitation && <button type="button" onClick={() => run("copy-invite", async () => { await navigator.clipboard.writeText(invitation); setNotice("Invitation copied."); })} disabled={busy}>Copy invitation</button>}
          <button type="button" onClick={() => downloadHandoff("request", request)}>Download request</button>
        </div>
        {status("copy-invite")}{status("issue")}{status("invite")}{status("import-request")}
        {room && <p className={styles.hint}><a target="_blank" rel="noopener noreferrer" href={"/workspace?role=curator&vault=" + vaultName + "#invite=" + room}>Open this inbox in a new tab ↗</a></p>}
        {roomAwardedTo ? <>
          <h4>Award delivered</h4>
          <p role="status">The relay holds the award for <AddressChip value={roomAwardedTo} />, authorized in another tab or session. This desk shows the settlement receipt once it is mined.</p>
        </> : <>
          <h4>Solver offers</h4>
          <p className={styles.hint}>{room ? "Refresh the shared inbox to see signed offers. You can also import a solver’s quote file." : "Send the invitation to a solver and import the signed quote file they return."}</p>
          <div className={styles.actions}>
            {room && <button type="button" disabled={busy} onClick={() => run("refresh-quotes", refresh)}>{label("refresh-quotes", "Refresh quotes")}</button>}
            {file("import-quote", "Import solver quote", async f => { const q = await checkedQuote(await readHandoffFile(f), request); addOffers([q]); setReading(await inspectExternalRfq(s, request)); setNotice("Solver signature verified. Select an offer to authorize it."); })}
          </div>
        </>}
        {status("refresh-quotes")}{status("import-quote")}
      </div>}
      {!curator && !award && <div className={styles.block}>
        {myBid && !replacing ? <>
          <h4>Your signed bid</h4>
          <p><strong title={exact(myBid.offeredBuy, buy)}>{amount(myBid.offeredBuy, buy)}</strong> for {amount(myBid.remainingSell, sell)} · expires {atTime(myBid.expiresAt)}</p>
          <div className={styles.actions}>
            <button type="button" onClick={() => downloadHandoff("quote", myBid)}>Download signed quote</button>
            {!won && !winner && <button type="button" disabled={busy} onClick={() => { setReplacing(true); setPayment(""); setNoticeState({ id: "", text: "" }); }}>Replace bid</button>}
          </div>
          {status("sign-quote")}
        </> : <>
          <label>Payment for the remainder · {tokenLabel(symbols, buy)}<input inputMode="decimal" value={payment} onChange={e => setPayment(e.target.value.trim())} disabled={busy} aria-invalid={short || below || undefined} /></label>
          {buyBalance !== undefined && <p className={styles.hint}>Your balance: {amount(buyBalance, buy)}</p>}
          {cannotCover
            ? <p className="inline-warning" role="alert">This request needs at least {amount(floor!, buy)}; you hold {amount(buyBalance!, buy)}.{" "}
              {faucet ? faucetStatus?.cooling ? "Your next faucet drip is in " + (faucetStatus.wait ?? "24 h") + "." : "Get test tokens below." : ""}</p>
            : short && <p className="inline-warning" role="alert">This payment is more than your {tokenLabel(symbols, buy)} balance. If your quote won you could not settle it, so lower the payment.</p>}
          {below && !cannotCover && <p className="inline-warning" role="alert">The curator accepts at least {amount(floor!, buy)}.</p>}
          <p className={styles.hint}>Offer the total payment for this remainder. You pay network costs and charge zero explicit fee. {isPublic
            ? (keeperRun ? "Your bid lasts up to 45 minutes, or until the request ends, so it can still win when the keeper's runs start late. "
              : "Your bid lasts up to 20 minutes, long enough for the award and your settlement. ") + awardWait +
              (keeperRun && chainNow > 0n && BigInt(request.intent.deadline) - chainNow < 900n
                ? " This request ends in under 15 minutes. The keeper replaces it 5 minutes before the end, so if your bid has not won by then, quote the new request." : "")
            : "Your bid lasts up to three minutes. " + (room ? "The invite relay will send your signed offer to the curator." : "Return the signed quote file to the curator.")}</p>
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={busy || !payment || short || below || requestOver} onClick={() => run("sign-quote", signQuote, true)}>{label("sign-quote", "Sign solver quote")}</button>
            <button type="button" disabled={busy} onClick={() => run("refresh-remainder", refresh)}>{label("refresh-remainder", "Refresh remainder")}</button>
            {replacing && <button type="button" disabled={busy} onClick={() => setReplacing(false)}>Keep current bid</button>}
            {quote && !myBid && <button type="button" onClick={() => downloadHandoff("quote", quote)}>Download signed quote</button>}
          </div>
          {status("sign-quote")}{status("refresh-remainder")}
        </>}
        {faucet && needsFaucet && <FaucetButton deployment={{ faucet, currencies: d.currencies, decimals: d.decimals }} account={account} client={client}
            wallet={s.wallet} primary onTransaction={onTransaction} onFunded={readBuyBalance} onStatus={setFaucetStatus} />}
        {won ? requestOver || roomExpired ? <p role="status">{solverText.awardExpired}</p> : <>
          <p role="status">Your quote won. Sign a short message (no gas) to load the award, then approve the exact payment.</p>
          <button type="button" className={styles.primary} disabled={busy} onClick={() => run("claim", () => claimAward(room, isPublic), true)}>{label("claim", "Load your award")}</button>
          {status("claim")}
        </> : winner ? <p className={styles.hint}>This request was awarded to another solver.</p>
          : requestOver || roomExpired ? <p className={styles.hint} role="status">{expiredRequest}</p>
          : myQuote && isPublic && <p className={styles.hint} role="status">{keeperRun ? "Waiting for the keeper’s award. " + timing : "Waiting for the curator’s award. This desk checks the request every 15 seconds."}</p>}
      </div>}
      {offers.length > 0 && (curator || !myBid) && <div className={styles.offers} role={curator ? "radiogroup" : undefined} aria-label="Signed solver offers">
        {offers.map(q => {
          const id = externalQuoteDigest(q, d);
          const stale = BigInt(q.remainingSell) !== reading.remainingSell || BigInt(q.expiresAt) <= reading.now;
          const held = curator ? solverBalances[q.solver.toLowerCase()] : undefined;
          const unfunded = held !== undefined && held < BigInt(q.offeredBuy);
          const terms = <><strong title={exact(q.offeredBuy, buy)}>{amount(q.offeredBuy, buy)}</strong><small>For {amount(q.remainingSell, sell)} · {stale ? "Refresh or request a new bid" : "Expires " + atTime(q.expiresAt)}</small>
            {held !== undefined && <small className={unfunded ? styles.err : undefined}>Solver holds {amount(held, buy)}{unfunded ? ": not enough to pay this offer" : ""}</small>}</>;
          // The solver chip sits outside the label so its Copy button never doubles as the row's control.
          return <div key={id} className={styles.offer} data-selected={id === selected}>
            {curator && !award ? <label>
              <input type="radio" name={"offer-" + request.intentDigest} aria-label={"Select quote from " + q.solver} disabled={busy || stale || unfunded} checked={id === selected} onChange={() => { select(id); setNotice(""); setError(""); }} />
              <span>{terms}</span>
            </label> : <span>{terms}</span>}
            <AddressChip value={q.solver} />
          </div>;
        })}
      </div>}
      {curator && quote && (award || !roomAwardedTo) && <div className={styles.block}>
        {!award ? <>
          {difference !== undefined && <p className={styles.comparison}>{difference === 0n
            ? "This offer matches the best bid from another solver in this inbox."
            : amount(difference > 0n ? difference : -difference, buy) + (difference > 0n ? " more" : " less") +
              " than the best bid from another solver in this inbox for the same inventory."}</p>}
          <p>Authorize this offer with two signatures. One records your choice. The other permits settlement within your original vault limits. Anyone holding that second signature can use it until the intent expires.</p>
          <button type="button" className={styles.primary} disabled={busy || !same(request.intent.vault, vault)} onClick={() => run("authorize", async () => {
            awardFrom.current = await client.getBlockNumber().catch(() => undefined);
            const a = await signExternalAward(s, request, quote);
            setAward(a);
            if (room) {
              try {
                const posted: { awardedTo?: unknown } = await exchange(relay + "/" + room, a, publisherKey.current || undefined);
                setRoomAwardedTo(typeof posted.awardedTo === "string" ? posted.awardedTo : quote.solver);
                return;
              } catch (e) {
                setNotice("Authorized, but the relay did not take the award: " + walletMessage(e) + " Send the private settlement packet below instead.");
                return;
              }
            }
            setNotice("Authorized. Deliver the private settlement packet to the selected solver.");
          }, true)}>{label("authorize", "Authorize selected quote")}</button>
          {status("authorize")}
        </> : <>
          {roomAwardedTo ? <>
            <h4>Award delivered</h4>
            <p>The relay holds the award for <AddressChip value={quote.solver} />. Only that wallet can read it, and its desk loads it within 15 seconds. The clearinghouse enforces the original signed vault limits.</p>
            <details><summary>Send it out of band instead</summary>
              <button type="button" onClick={() => downloadHandoff("settlement-private", { request, quote, award })}>Download private settlement packet</button>
            </details>
          </> : <>
            <h4>Private settlement packet</h4>
            <p>Send this executable authorization directly to <AddressChip value={quote.solver} /> over your private channel. The wallet and bid expiry are checked by this desk. The clearinghouse enforces the original signed vault limits.</p>
            <button type="button" className={styles.primary} onClick={() => downloadHandoff("settlement-private", { request, quote, award })}>Download private settlement packet</button>
          </>}
          {status("authorize")}
          <label>Settlement transaction hash<input className="mono-input" value={settlementHash} placeholder="0x…" aria-invalid={badSettlementHash} aria-describedby={badSettlementHash ? "settlement-hash-error" : undefined} onChange={e => setHash(e.target.value.trim())} /></label>
          {badSettlementHash && <p id="settlement-hash-error" className={styles.err} role="alert">{mono0x("Enter a 0x… 66-character hash.")}</p>}
          <button type="button" disabled={busy || !isHash(settlementHash)} onClick={() => run("verify", () => loadProof(settlementHash as Hash))}>{label("verify", "Verify settlement")}</button>
          {status("verify")}
        </>}
      </div>}
      {!curator && !award && <div className={styles.block}>{file("import-packet", "Import settlement packet", importPacket)}{status("import-packet")}</div>}
      {awardOver && <div className={styles.block}><p role="status">{solverText.awardExpired}</p></div>}
      {!curator && award && quote && funding && !awardOver && <div className={styles.block}>
        <h4>Fund this settlement</h4>
        {status("claim")}{status("import-packet")}
        <p>Pay {amount(funding.required, buy)} to the vault. Wallet balance {amount(funding.balance, buy)}. Current allowance {amount(funding.allowance, buy)}.</p>
        <p className={styles.hint}>Another public fill before mining reduces the remaining inventory and your payment proportionally.</p>
        {funding.balance < funding.required && <p>Fund this solver wallet with {tokenLabel(symbols, buy)} before executing.</p>}
        {submitted ? <><p>Submitted {explorer ? <a className="text-link" href={txUrl(submitted)} target="_blank" rel="noopener noreferrer">{compact(submitted)}</a> : <code>{compact(submitted)}</code>}</p><button type="button" disabled={busy} onClick={() => run("receipt", async () => { const mined = await confirmedLP(client, submitted); await loadProof(mined.transactionHash); })}>{label("receipt", "Check settlement receipt")}</button>{status("receipt")}</> :
          funding.allowance < funding.required ? <>
            <button type="button" className={styles.primary} disabled={busy || !!approval || funding.balance < funding.required} onClick={() => run("approve", async () => {
              const hash = await approveExternal(s, request, quote, award);
              setApproval(hash);
              await confirmed(hash, "Exact payment approved.", "Approve " + tokenLabel(symbols, buy) + " payment");
              setApproval(undefined);
              setFunding(await externalFunding(s, request, quote, award));
            }, true)}>{label("approve", "Approve exact payment")}</button>
            {status("approve")}
            {approval && !busy && <p role="status">Approval pending{explorer ? <>: <a className="text-link" href={txUrl(approval)} target="_blank" rel="noopener noreferrer">View on Blockscout ↗</a></> : "."}{" "}
              <button type="button" onClick={() => run("approve", async () => {
                await confirmedLP(client, approval);
                setApproval(undefined);
                setFunding(await externalFunding(s, request, quote, award));
                setNotice("Exact payment approved.");
              })}>Check again</button></p>}
          </> :
          <>
            <button type="button" className={styles.primary} disabled={busy || funding.balance < funding.required} onClick={() => run("settle", async () => {
              const hash = await executeExternal(s, request, quote, award); setSubmitted(hash);
              const mined = await confirmed(hash, "Settled.", "Settle solver quote"); setHash(mined.transactionHash); await loadProof(mined.transactionHash);
            }, true)}>{label("settle", "Simulate and settle")}</button>
            {status("settle")}
          </>}
      </div>}
      <details className={styles.identity}><summary>Request identity and signed terms</summary>
        <p>Vault <AddressChip value={request.intent.vault} /><br />Clearinghouse <AddressChip value={d.clearinghouse} /><br />Intent <code>{request.intentDigest}</code></p>
        <pre>{JSON.stringify(request.intent, null, 2)}</pre>
      </details>
      <button type="button" disabled={busy} onClick={reset}>Close request</button>
    </>}
    {proof && request && quote && <div className={styles.receipt} role="status">
        <h4>Settlement confirmed</h4>
        <p><strong>{amount(proof.paidBuy, buy)}</strong> paid by solver <AddressChip value={quote.solver} /> for {amount(proof.remainingSell, sell)}.</p>
        <p>Public swaps supplied {amount(proof.flowBuy, buy)}. The vault received {amount(BigInt(proof.flowBuy) + BigInt(proof.paidBuy), buy)} in total.</p>
        {proof.quoteExpiredAtInclusion && <p>Mined after the offchain quote expired.</p>}
        <details><summary>Signed quote</summary><p>Quote <code>{externalQuoteDigest(quote, d)}</code></p></details>
        <p>Block {proof.blockNumber}{explorer && <> · <a className="text-link" href={txUrl(proof.hash)} target="_blank" rel="noopener noreferrer">View on Blockscout ↗</a></>}</p>
        <button type="button" disabled={busy} onClick={() => run("copy-hash", async () => { await navigator.clipboard.writeText(proof.hash); setNotice("Settlement hash copied."); })}>Copy receipt hash</button>
        <button type="button" onClick={() => downloadHandoff("verified-settlement", { request, quote, transactionHash: proof.hash })}>Download verification file</button>
        <button type="button" onClick={reset}>Close receipt</button>
        {status("copy-hash")}{status("settle")}{status("receipt")}{status("verify")}{status("import-receipt")}
      </div>}
    {error && <p className={styles.err} role="alert">{error}</p>}
    {notice.text && !placed.notice && <p className={styles.notice} role="status">{notice.text}</p>}
    <p className={styles.footer}><Link prefetch={false} className="text-link" href="/replay/solver"><span className={styles.nowrap}>Watch two solvers compete →</span></Link>
      {!curator && <> · <a className="text-link" href="/solver-integration.md">Connect a quoting service</a></>}</p>
  </section>;
}

/**
 * Why a listed request cannot take a quote right now, or null: its order is open but sold out, lapsed or held by a price
 * gap, or its vault rests a different order, and the clearinghouse settles only the open order's intent until it closes.
 */
function stuckOrder(snapshot: PairSnapshot | null | undefined, vaults: readonly Address[], row: OpenRequest): Pick<OpenOrder, "line"> | null {
  const i = vaults.findIndex(v => same(v, row.vault));
  const v = snapshot?.vaults[i];
  if (!snapshot || !v?.flowOpen || !row.flowId) return null;
  if (!same(v.flowId, row.flowId)) return { line: "Waits until vault " + (i === 0 ? "A" : "B") + "'s open order closes" };
  const order = openOrder(snapshot, i);
  return order && order.kind !== "resting" ? order : null;
}

/** The public open requests, read without a wallet: the product working before the visitor connects. */
export function OpenRequestsPreview({ vaults, decimals, symbols }: {
  vaults: readonly Address[]; decimals: readonly [number, number]; symbols: readonly (string | undefined)[];
}) {
  const [listing, setListing] = useState<Listing>();
  const { snapshot } = usePair("trading");
  const load = useCallback(async () => {
    try {
      const res = await fetch(relay + "?open=1", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15000) });
      const body: unknown = await res.json().catch(() => null);
      const off = !res.ok || (!!body && typeof body === "object" && "available" in body && body.available === false);
      setListing({ relay: !off, rows: off ? [] : openRequests(body), at: Date.now() });
    } catch { /* Keep the last listing; the next poll retries. */ }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useVisibleInterval(() => { void load(); }, 15_000);
  const name = (vault: Address) => {
    const i = vaults.findIndex(v => same(v, vault));
    return i < 0 ? undefined : i === 0 ? "A" : "B";
  };
  const rows = listing?.rows.filter(r => name(r.vault) && !r.awardedTo) ?? [];
  if (!listing?.relay) return null;
  return <div className={styles.block}>
    <h3>Open requests</h3>
    {rows.length === 0
      ? <p className={styles.hint}>No open requests right now. This list refreshes every 15 seconds.</p>
      : <ul className={styles.requests}>
        {rows.map(row => {
          const sold = row.sellToken0 ? 0 : 1;
          const stuck = stuckOrder(snapshot, vaults, row);
          return <li key={row.id} className={styles.offer}>
            <span>
              <strong>Sell {formatAmount(row.sellAmount, decimals[sold])} {tokenLabel(symbols, sold)} for {tokenLabel(symbols, sold === 0 ? 1 : 0)}</strong>
              <small>Vault {name(row.vault)} · {row.keeper ? "keeper request" : "curator request"} · {row.deadline !== undefined && snapshot
                ? timeLeft(Number(row.deadline), snapshot.timestamp)
                : timeLeft(row.expires, Math.floor(listing.at / 1000))} · {row.bids} {row.bids === 1 ? "bid" : "bids"}</small>
            </span>
            <small>{stuck ? stuck.line : "Connect a wallet to quote"}</small>
          </li>;
        })}
      </ul>}
  </div>;
}
