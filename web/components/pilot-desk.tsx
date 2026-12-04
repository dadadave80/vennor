"use client";
import { AppHeader } from "./app-header";

import { useState } from "react";
import { formatUnits, parseUnits } from "viem";
import { fullAmount } from "@/lib/format";
import { assessDepth, compareCashExit, compareOrder, fairBid, readDepthSeries, type DepthSeries, type PilotOrder } from "@/lib/pilot";
import receipt from "../../evidence/buyback-rehearsal.json";
import sample from "../public/pilot-depth-example.json";

const usdc = (units: number) => BigInt(units) * 1_000_000n;
/** Display only: grouped, with a true minus sign. Inputs keep the plain decimal from formatUnits. */
const amount = (atoms: bigint) => fullAmount(atoms, 6).replace(/^-/, "−");
const order: PilotOrder = {
  sellerFallback: BigInt(receipt.sellerFallback.netQuote), buyerFallback: BigInt(receipt.buyerOutsideCost),
  sellerFloor: BigInt(receipt.signedMinimumGrossQuote), buyerCap: BigInt(receipt.buyerBudget),
  sellerCost: 0n, buyerCost: BigInt(receipt.initial.networkCost), expires: Number(receipt.expiresAt) - Number(receipt.quotedAt),
};
const openingBid = formatUnits(BigInt(receipt.initial.proceeds), 6);
const cashOffers = [
  { desk: "KeyPebble Capital", proceeds: usdc(1002), fee: usdc(2), expires: 15 },
  { desk: "Summermute OTC", proceeds: usdc(1005), fee: usdc(3), expires: 8 },
];

function readAmount(value: string) {
  return /^\d{1,12}(\.\d{1,6})?$/.test(value) ? parseUnits(value, 6) : null;
}

function Clock({ time, advance }: { time: number; advance: () => void }) {
  return <div className="clock"><span>Scenario clock <b>+{time}s</b></span>
    <button type="button" onClick={advance}>Advance 5 seconds</button></div>;
}

function Buyback() {
  const [round, setRound] = useState(1);
  const [time, setTime] = useState(0);
  const [price, setPrice] = useState(openingBid);
  const [ledger, setLedger] = useState<{ round: number; spend: bigint; outcome: string }[]>([]);
  const closed = ledger.find(entry => entry.round === round);
  const remaining = ledger.reduce((balance, entry) => balance - entry.spend, usdc(6000));
  const openingBudget = remaining + (closed?.spend ?? 0n);
  const limits = { ...order, buyerCap: openingBudget < order.buyerCap ? openingBudget : order.buyerCap };
  const bid = readAmount(price);
  const result = bid === null ? null : compareOrder(limits, bid, time);
  const comparisons = result && [
    { party: "Vault receives", outside: amount(order.sellerFallback), net: amount(result.proceeds), gain: amount(result.sellerGain) },
    { party: "Buyer pays", outside: amount(order.buyerFallback), net: amount(result.spend), gain: amount(result.buyerGain) },
  ];
  const revised = fairBid(limits);
  function close(choice: "filled" | "standalone" | "declined") {
    if (closed || (choice === "filled" && result?.status !== "eligible")) return;
    if (choice === "standalone" && time >= order.expires) return;
    const outcome = time >= order.expires ? "expired" : choice;
    setLedger([...ledger, { round, spend: choice === "filled" && result ? result.spend : 0n, outcome }]);
  }
  function next() {
    setRound(round + 1); setTime(0); setPrice(openingBid);
  }
  const status = closed ? (closed.outcome === "filled" ? "Simulated fill recorded"
    : closed.outcome === "standalone" ? "Vault fallback selected" : "Closed without a fill")
    : !result ? "Enter a price in USDC" : result.status === "expired" ? "Quote expired"
    : result.status === "eligible" ? "Both sides improve" : "Decline these terms";
  const tone = closed ? (closed.outcome === "filled" ? undefined : "neutral")
    : !result ? "neutral" : result.status === "eligible" ? undefined : "warn";
  return <>
    <h2>Buy 1 WETH from a rebalance</h2>
    <p>Arrakish Treasury sells inventory to reset its vault position. A mock buyback desk wants the full 1 WETH.
      Compare the same size and end position on each route. All prices and costs in this desk are synthetic.</p>
    <div className="pilot-order"><strong>Buyback {round} of 3</strong><span>{amount(remaining)} USDC left in the desk’s simulated budget</span></div>
    <label>Bid for the full 1 WETH (USDC)<input inputMode="decimal" value={price} disabled={!!closed}
      onChange={e=>setPrice(e.target.value)} /></label>
    {comparisons && <>
      <div className="buyback-table table-scroll"><table><caption>Quote comparison in USDC</caption>
        <thead><tr><th>Participant</th><th>Outside route</th><th>Proposed net</th><th>Improvement</th></tr></thead>
        <tbody>{comparisons.map(row => <tr key={row.party}><th scope="row">{row.party}</th>
          <td>{row.outside}</td><td>{row.net}</td><td>{row.gain}</td></tr>)}</tbody>
      </table></div>
      <section className="buyback-ledgers" aria-labelledby="buyback-comparison">
        <h3 id="buyback-comparison">Quote comparison in USDC</h3>
        {comparisons.map(row => <div key={row.party}>
          <h4>{row.party}</h4>
          <dl><div><dt>Improvement</dt><dd>{row.gain}</dd></div>
            <div><dt>Outside route</dt><dd>{row.outside}</dd></div>
            <div><dt>Proposed net</dt><dd>{row.net}</dd></div></dl>
        </div>)}
      </section>
    </>}
    <p className="pilot-note">The buyer budgets {amount(order.buyerCost)} USDC for gas. The vault pays zero explicit fee and requires at least {amount(order.sellerFloor)} USDC.
      The buyer’s all-in limit for this order is {amount(limits.buyerCap)} USDC. The quotes expire at +{order.expires}s.</p>
    {!closed && <Clock time={time} advance={()=>setTime(time+5)} />}
    <div className="pilot-result" role="status" data-tone={tone}><strong>{status}</strong>
      {!closed && result?.status === "revise" && <span>{revised === null
        ? "The remaining limits leave no price that improves both sides." : "Request a revised bid before the quotes expire."}</span>}</div>
    {!closed ? <div className="pilot-actions">
      <button disabled={revised === null || time >= order.expires || result?.status === "eligible"}
        onClick={()=>revised !== null && setPrice(formatUnits(revised, 6))}>Request fairer mock bid</button>
      <button disabled={result?.status !== "eligible"} onClick={()=>close("filled")}>Record simulated fill</button>
      <button disabled={time >= order.expires} onClick={()=>close("standalone")}>Use vault fallback</button>
      <button onClick={()=>close("declined")}>Close without filling</button>
    </div> : round < 3 && <button onClick={next}>Open next buyback</button>}
    {ledger.length > 0 && <ol aria-label="Buyback history">{ledger.map(entry =>
      <li key={entry.round}>Order {entry.round} · {entry.outcome} · {amount(entry.spend)} USDC budget used</li>)}</ol>}
    <details><summary>Inspect the recorded buyback on a local test chain</summary>
      <p>The local buyer received {formatUnits(BigInt(receipt.settlement.receivedBase), receipt.baseDecimals)} test WETH for {amount(BigInt(receipt.settlement.paidQuote))} test USDC.
        The vault received {amount(BigInt(receipt.settlement.realized.sellerGain))} USDC more than its funded fallback.
        In the same transaction it installed its signed range from tick {receipt.settlement.lower} to {receipt.settlement.upper}.
        The transaction used {Number(receipt.settlement.gasUsed).toLocaleString("en-US")} gas.</p>
      <p>At the test run’s gas conversion rate, the buyer spent {amount(BigInt(receipt.settlement.realized.buyerSpend))} USDC all-in,
        or {amount(BigInt(receipt.settlement.realized.buyerGain))} less than the synthetic outside price. Setup and approvals are excluded.</p>
      <a href="/recordings/buyback" download>Download reconciled receipt (JSON)</a>
    </details>
  </>;
}

function Depth() {
  const [limit, setLimit] = useState(25);
  const [imported, setImported] = useState<DepthSeries | null>(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const series = imported ?? sample;
  const depth = assessDepth(series.windowSeconds, limit, series.intervals);
  const covered = depth.pass + depth.fail;
  async function loadFile(file: File) {
    setReading(true);
    setError("");
    try {
      if (file.size > 256 * 1024) throw Error("Choose a JSON file under 256 KiB.");
      setImported(readDepthSeries(await file.text()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read this series.");
    } finally {
      setReading(false);
    }
  }
  return <>
    <h2>Did the pool deliver the promised depth?</h2>
    <p>{imported ? "Operator-supplied observations" : "Synthetic observations"} for <strong>{series.pool}</strong> from {series.startUtc}.
      Each interval prices the same base size worth ${series.sizeUsdAtReference.toLocaleString("en-US")} at the reference mark, in both directions.</p>
    <details><summary>Use your own pool observations</summary>
      <p>Use two simultaneous pool quotes for the stated size. Interval boundaries are seconds after the UTC start. Leave gaps where either quote is missing.</p>
      <a href="/pilot-depth-example.json" download>Download example JSON</a>
      <label>Open observations locally<input type="file" accept=".json,application/json" disabled={reading} onChange={e=>{
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void loadFile(file);
      }} /></label>
      {imported && <button disabled={reading} onClick={()=>{setImported(null); setError("");}}>Restore synthetic example</button>}
      {error && <p role="alert">{error} The displayed series is unchanged.</p>}
    </details>
    <label>Maximum price impact in either direction <strong>{limit} bps</strong>
      <input type="range" min={0} max={50} value={limit} onChange={e=>setLimit(Number(e.target.value))} /></label>
    <div className="pilot-result" role="status"><strong>{covered ? (100 * depth.pass / covered).toFixed(1) + "% of observed time within target" : "No two-sided observations"}</strong>
      <span>{depth.pass} seconds within target · {depth.fail} outside · {depth.unknown} unobserved</span></div>
    <div className="table-scroll"><table><caption>Pool-only observations</caption><thead><tr><th>Seconds</th><th>Buy impact</th><th>Sell impact</th><th>Target</th></tr></thead>
      <tbody>{series.intervals.map(o=><tr key={o.start}><th>{o.start}–{o.end}</th><td>{o.buyBps} bps</td><td>{o.sellBps} bps</td><td>{Math.max(o.buyBps,o.sellBps)<=limit ? "Met" : "Missed"}</td></tr>)}</tbody></table></div>
    <p className="pilot-note">Coverage is {covered} of {series.windowSeconds} seconds. Routed liquidity, LP returns and maintenance cost require separate observations.</p>
    <p>Vault management charges for this window: {series.managementCharges
      ? <>{amount(BigInt(series.managementCharges.usdcAtoms))} USDC · Source: {series.managementCharges.source}</>
      : "unknown"}. The total measures charges across the window. Attributing them to a particular depth outcome requires further data.</p>
  </>;
}

function CashExit() {
  const [time,setTime] = useState(0);
  const [minimum,setMinimum] = useState("1995");
  const floor = readAmount(minimum);
  const best = floor === null ? null : compareCashExit(usdc(1000),usdc(998),floor,cashOffers,time);
  return <>
    <h2>Compare cash with an in-kind exit</h2>
    <p>The sample redemption pays 0.5 WETH and 1,000 USDC. Selling that WETH immediately elsewhere yields a modeled 998 USDC after costs. Both desk offers cover the same 0.5 WETH.</p>
    <label>Minimum total cash (USDC)<input inputMode="decimal" value={minimum} onChange={e=>setMinimum(e.target.value)} /></label>
    <Clock time={time} advance={()=>setTime(time+5)} />
    <div className="table-scroll"><table><caption>Cash alternatives for this redemption</caption><thead><tr><th>Route</th><th>LP cost</th><th>Total net</th><th>Availability</th></tr></thead>
      <tbody>{cashOffers.map(o=><tr key={o.desk}><th>{o.desk}</th><td>{amount(o.fee)}</td><td>{amount(usdc(1000)+o.proceeds-o.fee)}</td><td>{time<o.expires ? 'Until +'+o.expires+'s' : 'Expired'}</td></tr>)}</tbody></table></div>
    <div className="pilot-result" role="status" data-tone={best ? undefined : "neutral"}><strong>{floor === null ? "Enter a valid minimum" : best ? best.desk+' offers '+amount(best.cash)+' USDC net' : "Keep the in-kind exit available"}</strong>
      <span>{best ? amount(best.gain)+' USDC above immediate conversion.' : 'The independent conversion benchmark is 1,998 USDC.'}</span></div>
    <p className="pilot-note">This cash comparison is a preview. The connected vault pays in kind. <a href="/workspace">Open vault workspace</a></p>
  </>;
}

const views = ["Rebalance & buyback","Depth target","LP cash exit"] as const;
export function PilotDesk() {
  const [view,setView] = useState<typeof views[number]>(views[0]);
  return <>
    <a className="skip-link" href="#main">Skip to simulations</a>
    <AppHeader current="/pilot" />
    <main id="main" className="main-shell pilot"><section className="intro"><h1 className="display-heading">Simulations</h1><p>Check Vennor’s execution terms on synthetic orders before trusting them with real ones. Every participant, price and clock here is fictional.</p></section>
      <nav className="pilot-nav" aria-label="Simulation scenarios">{views.map(v=><button key={v} aria-pressed={view===v} onClick={()=>setView(v)}>{v}</button>)}</nav>
      <section className="panel" hidden={view!==views[0]}><Buyback /></section>
      <section className="panel" hidden={view!==views[1]}><Depth /></section>
      <section className="panel" hidden={view!==views[2]}><CashExit /></section>
    </main>
  </>;
}
