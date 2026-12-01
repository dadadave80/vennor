import { formatUnits, parseUnits } from "viem";
import { compareOrder } from "./pilot";

export const reviewRoutes = ["paired", "seller", "buyer"] as const;
export type ReviewRoute = (typeof reviewRoutes)[number];
export const routeNames = { paired: "Paired quote", seller: "Seller’s outside quote", buyer: "Buyer’s outside quote" };

export interface ReviewQuote {
  source: string;
  amount: string;
  quotedAtUtc: string;
  expiresAtUtc: string;
  firmness: "" | "firm" | "indicative";
}

export interface QuoteReview {
  origin: "synthetic" | "operator";
  market: string;
  size: string;
  sellerObjective: string;
  buyerObjective: string;
  decisionUtc: string;
  sizeConfirmed: boolean;
  sellerCost: string;
  buyerCost: string;
  paired: ReviewQuote;
  seller: ReviewQuote;
  buyer: ReviewQuote;
}

const schema = "vennor.quote-review.v1";
export const reviewFileLimit = 65536;
const emptyQuote = (): ReviewQuote => ({ source: "", amount: "", quotedAtUtc: "", expiresAtUtc: "", firmness: "" });

export function blankQuoteReview(): QuoteReview {
  return {
    origin: "operator", market: "", size: "", sellerObjective: "", buyerObjective: "", decisionUtc: "",
    sizeConfirmed: false, sellerCost: "", buyerCost: "", paired: emptyQuote(), seller: emptyQuote(), buyer: emptyQuote(),
  };
}

export function exampleQuoteReview(): QuoteReview {
  const quote = (source: string, amount: string): ReviewQuote => ({
    source, amount, firmness: "firm", quotedAtUtc: "2026-11-01T10:00:00Z", expiresAtUtc: "2026-11-01T10:01:00Z",
  });
  return {
    origin: "synthetic", market: "Simulated WETH / USDC pool", size: "1",
    sellerObjective: "Sell 1 WETH and install the authorized vault range.",
    buyerObjective: "Acquire 1 WETH for the treasury.", decisionUtc: "2026-11-01T10:00:30Z",
    sizeConfirmed: true, sellerCost: "1", buyerCost: "2",
    paired: quote("Simulated paired bid P-01", "1994"),
    seller: quote("Simulated standalone rebalance S-01", "1994"),
    buyer: quote("Simulated treasury purchase B-01", "2004"),
  };
}

function atoms(value: string, decimals: number) {
  if (value.length > 80 || !/^\d+(?:\.\d+)?$/.test(value) || (value.split(".")[1]?.length ?? 0) > decimals) return null;
  const amount = parseUnits(value, decimals);
  return amount < 2n ** 256n ? amount : null;
}

function utc(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace("Z", ".000Z") ? time : null;
}

type ReviewTerms = Pick<ReturnType<typeof compareOrder>, "proceeds" | "spend" | "sellerGain" | "buyerGain">;
interface ReviewAssessment {
  status: "incomplete" | "unavailable" | "decline" | "improves";
  reasons: string[];
  terms: ReviewTerms | null;
}

export function assessQuoteReview(review: QuoteReview): ReviewAssessment {
  const missing: string[] = [], unavailable: string[] = [];
  const size = atoms(review.size, 18);
  const bid = atoms(review.paired.amount, 6), sellerFallback = atoms(review.seller.amount, 6), buyerFallback = atoms(review.buyer.amount, 6);
  const sellerCost = atoms(review.sellerCost, 6), buyerCost = atoms(review.buyerCost, 6);
  const decision = utc(review.decisionUtc);

  if (!review.market.trim()) missing.push("Identify the chain and pool.");
  if (size === null || size === 0n) missing.push("Enter a positive full size in WETH, up to 18 decimals.");
  if (!review.sellerObjective.trim() || !review.buyerObjective.trim()) missing.push("Describe both parties’ objectives.");
  if (decision === null) missing.push("Set the decision time in UTC.");
  else if (review.origin === "operator" && decision > Date.now()) unavailable.push("The decision time is in the future.");
  if (!review.sizeConfirmed) missing.push("Confirm that every quote covers its side’s full size and objective.");
  for (const [name, value] of [["Paired transfer", bid], ["Seller’s outside proceeds", sellerFallback], ["Buyer’s outside spend", buyerFallback],
    ["Seller’s paired costs", sellerCost], ["Buyer’s paired costs", buyerCost]] as const) {
    if (value === null) missing.push(`${name} needs a nonnegative USDC amount with up to six decimals.`);
  }
  for (const route of reviewRoutes) {
    const quote = review[route], name = routeNames[route];
    const start = utc(quote.quotedAtUtc), end = utc(quote.expiresAtUtc);
    if (!quote.source.trim()) missing.push(`${name} needs a source reference.`);
    if (!quote.firmness) missing.push(`Set the firmness of ${name.toLowerCase()}.`);
    if (start === null || end === null) missing.push(`${name} needs valid issue and expiry times in UTC.`);
    if (quote.firmness === "indicative") unavailable.push(`${name} was indicative.`);
    if (start !== null && end !== null && decision !== null) {
      if (end <= start) unavailable.push(`${name} has an empty validity window.`);
      else if (decision < start) unavailable.push(`${name} arrived after the decision.`);
      else if (end <= decision) unavailable.push(`${name} had expired at the decision.`);
    }
  }
  if (missing.length || bid === null || sellerFallback === null || buyerFallback === null ||
      sellerCost === null || buyerCost === null || decision === null) return {status:"incomplete", reasons:missing, terms:null};
  if (unavailable.length) return {status:"unavailable", reasons:unavailable, terms:null};
  const result = compareOrder({
    sellerFallback, buyerFallback, sellerCost, buyerCost, sellerFloor:sellerFallback, buyerCap:buyerFallback,
    expires: Math.min(...reviewRoutes.map(route => Date.parse(review[route].expiresAtUtc))),
  }, bid, decision);
  const {proceeds, spend, sellerGain, buyerGain} = result;
  const reasons: string[] = [];
  if (sellerGain <= 0n) reasons.push(sellerGain === 0n ? "The seller breaks even." : "The seller receives more on the outside route.");
  if (buyerGain <= 0n) reasons.push(buyerGain === 0n ? "The buyer breaks even." : "The buyer pays less on the outside route.");
  return {status:result.status === "eligible" ? "improves" : "decline", reasons, terms:{proceeds, spend, sellerGain, buyerGain}};
}

export function exportQuoteReview(review: QuoteReview): string {
  const { status, reasons, terms } = assessQuoteReview(review);
  const amountsUSDC = terms && Object.fromEntries(Object.entries(terms).map(([key, value]) => [key, formatUnits(value, 6)]));
  return JSON.stringify({schema, review, outcome:{status, reasons, amountsUSDC}}, null, 2);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected a Vennor quote review object.");
  return value as Record<string, unknown>;
}

function field(obj: Record<string, unknown>, key: string, maxLength = 256): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length > maxLength) throw Error(`Invalid review field: ${key}.`);
  return value;
}

export function importQuoteReview(text: string): QuoteReview {
  if (new TextEncoder().encode(text).byteLength > reviewFileLimit) throw Error("Choose a review under 64 KiB.");
  const envelope = object(JSON.parse(text));
  if (envelope.schema !== schema) throw Error("This file uses an unsupported review format.");
  const data = object(envelope.review);
  if ((data.origin !== "operator" && data.origin !== "synthetic") || typeof data.sizeConfirmed !== "boolean") {
    throw Error("The source or trade-scope confirmation is invalid.");
  }
  function readQuote(key: ReviewRoute): ReviewQuote {
    const row = object(data[key]);
    const firmness = field(row, "firmness");
    if (firmness !== "" && firmness !== "firm" && firmness !== "indicative") throw Error(`Invalid firmness for ${routeNames[key]}.`);
    return { source:field(row,"source"), amount:field(row,"amount",80), firmness,
      quotedAtUtc:field(row,"quotedAtUtc",32), expiresAtUtc:field(row,"expiresAtUtc",32) };
  }
  return {
    origin:data.origin, sizeConfirmed:data.sizeConfirmed, market:field(data,"market"), size:field(data,"size",80),
    sellerObjective:field(data,"sellerObjective"), buyerObjective:field(data,"buyerObjective"), decisionUtc:field(data,"decisionUtc",32),
    sellerCost:field(data,"sellerCost",80), buyerCost:field(data,"buyerCost",80),
    paired:readQuote("paired"), seller:readQuote("seller"), buyer:readQuote("buyer"),
  };
}
