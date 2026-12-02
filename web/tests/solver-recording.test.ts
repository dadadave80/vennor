import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  erc20Abi, formatTransactionReceipt, getAddress, parseEventLogs, recoverTypedDataAddress,
  type Address, type Hash, type RpcTransactionReceipt,
} from "viem";
import {
  externalQuoteDigest, externalQuoteTypedData, externalRfqTypedData, hashIntent,
  type ExternalRfq, type ExternalQuote,
} from "@vennor/sdk";

test("the public recording's signed bids reconcile with the winning wallet's mined transfer", async () => {
  const r = JSON.parse(readFileSync(new URL("../public/recordings/external-solver.json", import.meta.url), "utf8")) as {
    request: ExternalRfq; quotes: (ExternalQuote & { digest: Hash })[]; acceptedQuote: Hash;
    curator: Address; vault: Address; clearinghouse: Address; chainId: number; deploymentBlockHash: Hash;
    settlement: { paidBuy: string; remainingSell: string; flowBuy: string; hash: Hash };
    settlementBlockHash: Hash; transactionReceipt: RpcTransactionReceipt;
  };
  const request = r.request;
  expect(request.intentDigest).toBe(hashIntent(request.intent, {
    name: "VennorClearinghouse", version: "1", chainId: BigInt(r.chainId), verifyingContract: r.clearinghouse,
  }));
  expect(request.deploymentBlockHash).toBe(r.deploymentBlockHash);
  expect(await recoverTypedDataAddress({ ...externalRfqTypedData(request, r), signature: request.signature })).toBe(getAddress(r.curator));
  expect(new Set(r.quotes.map(q => getAddress(q.solver))).size).toBe(2);
  for (const quote of r.quotes) {
    expect(quote.deploymentBlockHash).toBe(request.deploymentBlockHash);
    expect(quote.intentDigest).toBe(request.intentDigest);
    expect(quote.remainingSell).toBe(r.settlement.remainingSell);
    expect(externalQuoteDigest(quote, r)).toBe(quote.digest);
    expect(await recoverTypedDataAddress({ ...externalQuoteTypedData(quote, r), signature: quote.signature })).toBe(getAddress(quote.solver));
  }
  const winner = r.quotes.find(q => q.digest === r.acceptedQuote)!;
  const receipt = formatTransactionReceipt(r.transactionReceipt);
  expect(receipt.status).toBe("success");
  expect(receipt.transactionHash).toBe(r.settlement.hash);
  expect(receipt.blockHash).toBe(r.settlementBlockHash);
  expect(getAddress(receipt.from)).toBe(getAddress(winner.solver));
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs });
  expect(transfers.some(({ args }) => getAddress(args.from) === getAddress(winner.solver) &&
    getAddress(args.to) === getAddress(r.vault) && args.value === BigInt(winner.offeredBuy))).toBe(true);
  expect(winner.offeredBuy).toBe(r.settlement.paidBuy);
  expect(BigInt(r.settlement.paidBuy) + BigInt(r.settlement.flowBuy)).toBeGreaterThanOrEqual(BigInt(request.intent.minBuyAmount));
});
