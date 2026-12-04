"use client";

import { useRef, useState } from "react";
import { formatUnits, parseUnits } from "viem";
import {
  assessQuoteReview, blankQuoteReview, exampleQuoteReview, exportQuoteReview, importQuoteReview,
  reviewFileLimit, reviewRoutes, routeNames, type QuoteReview, type ReviewQuote, type ReviewRoute,
} from "@/lib/quote-review";
import styles from "@/app/review/review.module.css";

interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  kind?: "text" | "amount" | "time";
  placeholder?: string;
}

function Field({ label, value, onChange, kind = "text", placeholder }: FieldProps) {
  const time = kind === "time";
  return <label className={styles.field}>
    <span>{label}</span>
    <input type={time ? "datetime-local" : "text"} step={time ? 1 : undefined}
      inputMode={kind === "amount" ? "decimal" : undefined} autoComplete="off" spellCheck={false}
      maxLength={kind === "amount" ? 80 : 256} placeholder={placeholder}
      value={time ? value.replace(/Z$/, "") : value}
      onChange={event => {
        let input = event.currentTarget.value;
        if (time && input) input = (input.length === 16 ? input + ":00" : input) + "Z";
        onChange(input);
      }} />
  </label>;
}

/** The entered outside amount, grouped like the paired amounts when it parses. */
function outsideMoney(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "—";
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return trimmed;
  return money(parseUnits(trimmed, 6));
}

function money(value: bigint, signed = false) {
  const magnitude = formatUnits(value < 0n ? -value : value, 6);
  const [whole, fraction] = magnitude.split(".");
  return (value < 0n ? "−" : signed && value > 0n ? "+" : "") +
    whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "");
}

const verdicts = {
  improves: "Both sides improve.",
  decline: "Decline this pairing.",
  unavailable: "Quotes unavailable.",
  incomplete: "Awaiting terms.",
};

function Outcome({ role, gain, proposed, outside }: {
  role: "seller" | "buyer"; gain?: bigint; proposed?: bigint; outside: string;
}) {
  return <div className={styles.outcome}>
    <h3>{role === "seller" ? "Vault seller" : "Inventory buyer"}</h3>
    <p className={styles.gain} data-sign={gain === undefined ? undefined : gain < 0n ? "loss" : "neutral"}>
      <span>{gain === undefined ? "—" : money(gain, true)}</span> <small>USDC</small>
    </p>
    <p className={styles.outcomeLegend}>Change vs. outside route</p>
    <dl className={styles.ledger}>
      <div><dt>{role === "seller" ? "Paired proceeds" : "Paired spend"}</dt><dd>{proposed === undefined ? "—" : money(proposed)}</dd></div>
      <div><dt>{role === "seller" ? "Outside proceeds" : "Outside spend"}</dt><dd>{outsideMoney(outside)}</dd></div>
    </dl>
  </div>;
}

type ReviewLane = QuoteReview["origin"];
type ScopeKey = "market" | "size" | "sellerObjective" | "buyerObjective";

export function QuoteReviewDesk() {
  const [drafts, setDrafts] = useState(() => ({ synthetic:exampleQuoteReview(), operator:blankQuoteReview() }));
  const [lane, setLane] = useState<ReviewLane>("synthetic");
  const [notice, setNotice] = useState("");
  const [filesOpen, setFilesOpen] = useState(false);
  const reading = useRef(0);
  const review = drafts[lane];
  const { status, terms, reasons } = assessQuoteReview(review);

  function change(values: Partial<QuoteReview>) {
    reading.current++;
    setNotice("");
    setDrafts(prev => ({...prev, [lane]:{...prev[lane], ...values}}));
  }

  function scope(key: ScopeKey, value: string) {
    change({[key]:value, sizeConfirmed:false});
  }

  function updateRoute(route: ReviewRoute, values: Partial<ReviewQuote>) {
    const previous = review[route];
    const sourceTerms = ["amount", "source", "quotedAtUtc", "expiresAtUtc"] as const;
    const termsChanged = sourceTerms.some(key => values[key] !== undefined && values[key] !== previous[key]);
    const firmness = lane === "operator" && termsChanged ? "" : previous.firmness;
    change({[route]:{...previous, firmness, ...values}});
  }

  function selectLane(next: ReviewLane) {
    reading.current++;
    setLane(next);
    setFilesOpen(next === "operator");
    setNotice("");
  }

  async function read(file: File) {
    const version = ++reading.current;
    try {
      if (file.size > reviewFileLimit) throw Error("Choose a review under 64 KiB.");
      const imported = importQuoteReview(await file.text());
      if (reading.current !== version) return;
      setDrafts(prev => ({...prev, [imported.origin]:imported}));
      setLane(imported.origin);
      setNotice("Review opened locally. The outcome was recalculated.");
    } catch (error) {
      if (reading.current !== version) return;
      setNotice(error instanceof SyntaxError ? "This file is not valid JSON." : error instanceof Error ? error.message : "Could not read this review.");
    }
  }

  function save() {
    const url = URL.createObjectURL(new Blob([exportQuoteReview(review)], {type:"application/json"}));
    const a = document.createElement("a");
    a.href = url;
    a.download = `vennor-${lane}-quote-review.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice("Review exported with the entered terms and calculated outcome.");
  }

  return <>
    <header className={styles.intro}>
      <h1>Quote review</h1>
      <p>Compare a paired trade with the routes the seller and buyer could take independently.</p>
    </header>

    <div className={styles.toolbar}>
      <div className={styles.tabs} role="group" aria-label="Review data">
        <button aria-pressed={lane === "synthetic"} onClick={() => selectLane("synthetic")}>Synthetic example</button>
        <button aria-pressed={lane === "operator"} onClick={() => selectLane("operator")}>My quotes</button>
      </div>
      <button className={styles.filesToggle} type="button" aria-expanded={filesOpen} aria-controls="review-file-actions"
        onClick={() => setFilesOpen(open => !open)}>Files <span aria-hidden="true">{filesOpen ? "▴" : "▾"}</span></button>
      <div id="review-file-actions" className={styles.files} data-open={filesOpen}>
        <label className={styles.fileButton}>Open JSON
          <input type="file" accept=".json,application/json" onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void read(file);
          }} />
        </label>
        <button onClick={save}>Export review <span aria-hidden="true">↓</span></button>
      </div>
    </div>
    {notice && <p className={styles.notice} role="status">{notice}</p>}

    <section id="decision" className={styles.receipt} aria-labelledby="review-verdict">
      <div className={styles.decision}>
        <div className={styles.receiptHeader}>
          <span>{lane === "synthetic" ? "Synthetic decision" : "Private decision"}</span>
          <span>{review.size ? `${review.size} WETH` : "WETH"} / USDC</span>
        </div>
        <h2 id="review-verdict" aria-live="polite">{verdicts[status]}</h2>
      </div>
      <div className={styles.pair}>
        <Outcome role="seller" gain={terms?.sellerGain} proposed={terms?.proceeds} outside={review.seller.amount} />
        <Outcome role="buyer" gain={terms?.buyerGain} proposed={terms?.spend} outside={review.buyer.amount} />
        <div className={styles.combined}><span>Combined change</span>
          <strong>{terms ? `${money(terms.sellerGain + terms.buyerGain, true)} USDC` : "—"}</strong>
        </div>
      </div>
      <div className={styles.terms}>
        <p className={styles.rationale}>
          {status === "improves" ? "Both sides beat their stated outside routes after costs."
            : status === "decline" ? reasons.join(" ")
            : status === "incomplete" ? "Complete the full-size quotes and their sources to compare the two routes."
            : reasons.join(" ")}
        </p>
        <label className={styles.bidLabel}>Paired transfer for the full size
          <span className={styles.bidInput}><input aria-label="Paired transfer for the full size in USDC" inputMode="decimal"
            autoComplete="off" maxLength={80} value={review.paired.amount} placeholder="Enter amount"
            onChange={e => updateRoute("paired", {amount:e.currentTarget.value})} /><span>USDC</span></span>
        </label>
      </div>
    </section>
    <p className={styles.privacy}>This review uses the terms you enter and runs in your browser. Export a file to keep a copy before reloading.</p>
    <a className={styles.historyLink} href="#overlap">Check two request histories <span aria-hidden="true">↓</span></a>

    <div className={styles.work} key={lane}>
      <section className={styles.scope} aria-labelledby="scope-heading">
        <h2 id="scope-heading">Trade scope</h2>
        <p>Use one pool, one full amount and one decision time. The review compares the prices you enter. Funding and signed vault limits need separate verification.</p>
        <div className={styles.fieldGrid}>
          <Field label="Chain and pool" value={review.market} onChange={v=>scope("market",v)} placeholder="Chain and pool address or reference" />
          <Field label="Full size in WETH" kind="amount" value={review.size} onChange={v=>scope("size",v)} />
          <Field label="Seller’s objective" value={review.sellerObjective} onChange={v=>scope("sellerObjective",v)} />
          <Field label="Buyer’s objective" value={review.buyerObjective} onChange={v=>scope("buyerObjective",v)} />
          <Field label="Decision time (UTC)" kind="time" value={review.decisionUtc} onChange={v=>change({decisionUtc:v})} />
        </div>
        <label className={styles.attest}><input type="checkbox" checked={review.sizeConfirmed}
          onChange={e=>change({sizeConfirmed:e.currentTarget.checked})} />
          <span>Each quote covers its side’s full size, pool and stated objective.</span>
        </label>
      </section>

      <section className={styles.quotes} aria-labelledby="quotes-heading">
        <h2 id="quotes-heading">Quote records</h2>
        <p>Enter total USDC for the full trade. Outside quotes already include costs. Record costs paid on the paired route separately.</p>
        {reviewRoutes.map(route => {
          const quote = review[route];
          const update = (values: Partial<ReviewQuote>) => updateRoute(route, values);
          return <details className={styles.quote} key={route}>
            <summary><strong>{routeNames[route]}</strong><span>{quote.firmness ? (quote.firmness === "firm" ? "Firm" : "Indicative") : "Enter terms"}</span></summary>
            <div className={styles.fieldGrid}>
              {route !== "paired" && <Field label={route === "seller" ? "Outside proceeds in USDC, net" : "Outside spend in USDC, all-in"} kind="amount" value={quote.amount} onChange={v=>update({amount:v})}/>}
              <Field label="Source reference" value={quote.source} onChange={v=>update({source:v})} placeholder="Desk and quote ID or receipt" />
              <label className={styles.field}><span>Quote firmness</span>
                <select value={quote.firmness} onChange={e=>update({firmness:e.currentTarget.value as ReviewQuote["firmness"]})}>
                  <option value="">Choose firmness</option><option value="firm">Firm</option><option value="indicative">Indicative</option>
                </select>
              </label>
              <Field label="Issued at (UTC)" kind="time" value={quote.quotedAtUtc} onChange={v=>update({quotedAtUtc:v})}/>
              <Field label="Expires at (UTC)" kind="time" value={quote.expiresAtUtc} onChange={v=>update({expiresAtUtc:v})}/>
              {route === "paired" && <>
                <Field label="Seller’s paired costs in USDC" kind="amount" value={review.sellerCost} onChange={v=>change({sellerCost:v})}/>
                <Field label="Buyer’s paired costs in USDC" kind="amount" value={review.buyerCost} onChange={v=>change({buyerCost:v})}/>
                <p className={styles.fieldHint}>Include each party’s fees and gas in USDC. Enter 0 for a known zero cost.</p>
              </>}
            </div>
          </details>;
        })}
        {status === "incomplete" && <details className={styles.checklist}>
          <summary>{reasons.length} {reasons.length === 1 ? "term needs" : "terms need"} attention</summary>
          <ul>{reasons.map(reason=><li key={reason}>{reason}</li>)}</ul>
        </details>}
        <a className={styles.back} href="#decision">See decision <span aria-hidden="true">↑</span></a>
      </section>
    </div>
  </>;
}
