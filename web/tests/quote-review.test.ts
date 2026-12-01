import { expect, test } from "bun:test";
import {
  assessQuoteReview, blankQuoteReview, exampleQuoteReview, exportQuoteReview, importQuoteReview,
} from "../lib/quote-review";

test("a positive total cannot override the seller's loss, and equality never counts as improvement", () => {
  const sample = exampleQuoteReview();
  expect(assessQuoteReview(sample)).toMatchObject({
    status: "decline", terms: { sellerGain: -1000000n, buyerGain: 8000000n, proceeds: 1993000000n, spend: 1996000000n },
  });
  sample.paired.amount = "1995";
  expect(assessQuoteReview(sample)).toMatchObject({status: "decline", terms: {sellerGain: 0n}});
  sample.paired.amount = "1995.000001";
  expect(assessQuoteReview(sample)).toMatchObject({status: "improves", terms: {sellerGain: 1n}});
});

test("each source must be available, firm and unexpired at the review instant", () => {
  for (const leg of ["seller", "buyer", "paired"] as const) {
    for (const changes of [
      { firmness: "indicative" as const }, { quotedAtUtc: "2026-11-01T10:00:31Z" },
      { expiresAtUtc: "2026-11-01T10:00:30Z" }, { expiresAtUtc: "2026-11-01T09:00:00Z" },
    ]) {
      const sample = exampleQuoteReview();
      Object.assign(sample[leg], changes);
      expect(assessQuoteReview(sample).status).toBe("unavailable");
      expect(assessQuoteReview(sample).terms).toBeNull();
    }
  }
  const sample = exampleQuoteReview();
  sample.seller.quotedAtUtc = sample.decisionUtc;
  expect(assessQuoteReview(sample).terms).not.toBeNull();
  sample.origin = "operator";
  sample.decisionUtc = "2099-11-01T10:00:30Z";
  for (const key of ["seller", "buyer", "paired"] as const) {
    sample[key].quotedAtUtc = "2099-11-01T10:00:00Z";
    sample[key].expiresAtUtc = "2099-11-01T10:01:00Z";
  }
  expect(assessQuoteReview(sample)).toMatchObject({status:"unavailable", terms:null});
});

test("require declared scope, exact precision, genuine timestamps, sources and known costs, including explicit zero", () => {
  expect(assessQuoteReview(blankQuoteReview()).status).toBe("incomplete");
  for (const input of ["", "-1", "12e2", "1.1234567", "0x1", "1,500"]) {
    const sample = exampleQuoteReview();
    sample.sellerCost = input;
    expect(assessQuoteReview(sample).status).toBe("incomplete");
  }
  const sample = exampleQuoteReview();
  sample.sellerCost = "0";
  expect(assessQuoteReview(sample).terms?.sellerGain).toEqual(0n);
  sample.buyer.source = " ";
  expect(assessQuoteReview(sample).terms).toBeNull();
  sample.buyer.source = "RFQ-17";
  sample.sizeConfirmed = false;
  expect(assessQuoteReview(sample).terms).toBeNull();
  sample.sizeConfirmed = true;
  sample.decisionUtc = "2026-02-31T10:00:30Z";
  expect(assessQuoteReview(sample).terms).toBeNull();
});

test("JSON round trips drafts, recomputes the decision, and rejects malformed or oversized imports", () => {
  for (const record of [exampleQuoteReview(), blankQuoteReview()]) {
    const exported = JSON.parse(exportQuoteReview(record));
    exported.outcome = {status: "improves", sellerGain: "99999999"};
    expect(importQuoteReview(JSON.stringify(exported))).toEqual(record);
    expect(assessQuoteReview(importQuoteReview(JSON.stringify(exported)))).toEqual(assessQuoteReview(record));
  }
  const raw = JSON.parse(exportQuoteReview(exampleQuoteReview()));
  for (const value of [null, [], {...raw, schema:"unknown"}, {...raw, review:{...raw.review, buyer:null}},
    {...raw, review:{...raw.review, seller:{...raw.review.seller, firmness:"probably"}}},
    {...raw, review:{...raw.review, buyerCost:1}}, {...raw, review:{...raw.review, sizeConfirmed:"true"}}]) {
    expect(() => importQuoteReview(JSON.stringify(value))).toThrow();
  }
  expect(() => importQuoteReview(" ".repeat(65537))).toThrow();
});

test("preserve atom precision well beyond Number.MAX_SAFE_INTEGER", () => {
  const sample = exampleQuoteReview();
  sample.seller.amount = "9007199254740993";
  sample.buyer.amount = "9007199254740994";
  sample.paired.amount = "9007199254740993.000001";
  sample.sellerCost = sample.buyerCost = "0";
  expect(assessQuoteReview(sample)).toMatchObject({status:"improves",terms:{sellerGain:1n,buyerGain:999999n}});
});
