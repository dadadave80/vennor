import { expect, test } from "bun:test";
import { compareOrder, fairBid, assessDepth, readDepthSeries, compareCashExit, type PilotOrder } from "../lib/pilot";
import sample from "../public/pilot-depth-example.json";
import receipt from "../../evidence/buyback-rehearsal.json";

const order: PilotOrder = {
  sellerFallback: 1994000000n, buyerFallback: 2004000000n, sellerFloor: 1992000000n,
  buyerCap: 2005000000n, sellerCost: 1000000n, buyerCost: 2000000n, expires: 30,
};
test("decline positive total surplus when the vault loses, then compare the revised quote", () => {
  expect(compareOrder(order, 1994000000n, 0)).toMatchObject({status:"revise", sellerGain:-1000000n, buyerGain:8000000n});
  const bid = fairBid(order)!;
  expect(compareOrder(order, bid, 29)).toMatchObject({status:"eligible", sellerGain:3500000n, buyerGain:3500000n});
  expect(compareOrder(order, bid, 30).status).toBe("expired");
});
test("a binding reserve or spend cap can exhaust the feasible interval", () => {
  expect(fairBid({...order, buyerCap:1995000000n})).toBeNull();
  expect(fairBid({...order, sellerFloor:2003000000n})).toBeNull();
  expect(compareOrder({...order, sellerFloor:2000000000n},1999000000n,0).status).toBe("revise");
});
test("the desk reproduces the receipt's rejected bid, revised bid and paid gas", () => {
  for (const quote of [receipt.initial, receipt.revised, receipt.settlement.realized]) {
    const limits = {
      sellerFallback: BigInt(receipt.sellerFallback.netQuote), buyerFallback: BigInt(receipt.buyerOutsideCost),
      sellerFloor: BigInt(receipt.signedMinimumGrossQuote), buyerCap: BigInt(receipt.buyerBudget),
      sellerCost: 0n, buyerCost: BigInt(quote.networkCost), expires: Number(receipt.expiresAt),
    };
    const comparison = compareOrder(limits, BigInt(quote.proceeds), Number(receipt.settlement.includedAt));
    expect(comparison.status === "eligible").toBe(quote.accepted);
    expect(comparison.sellerGain).toBe(BigInt(quote.sellerGain));
    expect(comparison.buyerGain).toBe(BigInt(quote.buyerGain));
  }
});
test("import a fixed-size pool observation series and reject ambiguous coverage", () => {
  const read = (value: unknown) => readDepthSeries(JSON.stringify(value));
  expect(read(sample)).toEqual(sample);
  expect(read({ ...sample, intervals: [] }).intervals).toEqual([]);
  const managementCharges = { usdcAtoms: "3912000", source: "window settlement log, rows 1 and 2" };
  expect(read({ ...sample, managementCharges }).managementCharges).toEqual(managementCharges);
  for (const changes of [{ pool: "" }, { startUtc: "2026-02-31T00:00:00Z" }, { sizeUsdAtReference: 0 },
    { intervals: [null] }, { intervals: sample.intervals.slice().reverse() }, { windowSeconds: 1 },
    { managementCharges: { ...managementCharges, usdcAtoms: "-1" } },
    { managementCharges: { ...managementCharges, source: "" } }]) {
    expect(() => read({ ...sample, ...changes })).toThrow();
  }
});
test("depth counts covered seconds, both directions, gaps and equality", () => {
  const intervals=[{start:0,end:10,buyBps:20,sellBps:25},{start:15,end:35,buyBps:24,sellBps:30}];
  expect(assessDepth(40,25,intervals)).toEqual({pass:10,fail:20,unknown:10});
  expect(assessDepth(40,25,[])).toEqual({pass:0,fail:0,unknown:40});
  expect(()=>assessDepth(40,25,[intervals[0],intervals[0]])).toThrow();
});
test("choose the best valid cash offer for the entire redemption and preserve in-kind fallback", () => {
  const offers=[{desk:"A",proceeds:305n,fee:1n,expires:10},{desk:"B",proceeds:307n,fee:1n,expires:4}];
  expect(compareCashExit(100n,302n,400n,offers,3)?.desk).toBe("B");
  expect(compareCashExit(100n,302n,400n,offers,4)?.desk).toBe("A");
  expect(compareCashExit(100n,305n,400n,offers,4)).toBeNull();
  expect(compareCashExit(100n,302n,405n,offers,4)).toBeNull();
  expect(compareCashExit(100n,302n,400n,offers,10)).toBeNull();
});
