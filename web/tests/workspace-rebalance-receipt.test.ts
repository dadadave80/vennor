import { expect, test } from "bun:test";
import archive from "../public/workspace/rebalance/evidence.json";
import { txUrl } from "../lib/chain";

test("the workspace receipt reconciles one vault's three mined transactions and signed floor", () => {
  expect(archive.chainId).toBe(1301);
  expect(archive.assets.map(token => token.symbol)).toEqual(["VDB", "VDA"]);
  const { rows, signedOrder: order, transactions: txs } = archive;
  expect(rows.map(row => row.event)).toEqual(["FlowOpened", "OrderFilled", "FlowClosed", "FlowSettled", "VaultSettled", "SingleSettled"]);
  const [opened, fill, closed, credit, residual, single] = rows;
  expect(rows.every(row => row.vault === archive.vault)).toBe(true);
  expect(rows.map(row => row.emitter.toLowerCase())).toEqual([archive.vault, archive.hook, archive.vault, archive.clearinghouse, archive.clearinghouse, archive.clearinghouse].map(address => address.toLowerCase()));
  expect(rows.map(row => row.txHash)).toEqual([txs[0]!.hash, txs[1]!.hash, ...Array(4).fill(txs[2]!.hash)]);
  for (const tx of txs) {
    expect(tx.status).toBe("success");
    expect(tx.blockHash).toMatch(/^0x[\da-f]{64}$/);
    expect(tx.explorerUrl).toBe(txUrl(tx.hash));
    expect(tx.from.toLowerCase()).toBe(order.curator.toLowerCase());
    expect(rows.filter(row => row.txHash === tx.hash).every(row => row.blockNumber === tx.blockNumber)).toBe(true);
  }
  expect(opened!.args.flowId).toBe(archive.flowId);
  expect(closed!.args.flowId).toBe(archive.flowId);
  expect(credit!.args.batchId).toBe(residual!.args.batchId);
  expect(single!.args.batchId).toBe(residual!.args.batchId);
  expect(order.sellToken0).toBe(false);
  expect(order.sellAmount).toBe(opened!.args.amount!);
  expect(order.nonce).toBe(residual!.args.nonce!);
  expect(order.minBuyAmount).toBe("1990199019901990199");
  expect(closed!.args.sold).toBe(fill!.args.sold);
  expect(closed!.args.bought).toBe(fill!.args.bought);
  expect(credit!.args.flowSell).toBe(fill!.args.sold);
  expect(credit!.args.flowBuy).toBe(fill!.args.bought);
  expect(BigInt(fill!.args.sold!) + BigInt(residual!.args.residualSell!)).toBe(BigInt(order.sellAmount));
  const gross = BigInt(fill!.args.bought!) + BigInt(residual!.args.residualBuy!);
  expect(gross).toBe(2_000_925_219_723_831_807n);
  expect(gross).toBeGreaterThan(BigInt(order.minBuyAmount));
  expect(residual!.args.explicitFeeQuote).toBe("0");
});
