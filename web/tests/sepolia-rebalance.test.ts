import { expect, test } from "bun:test";
import archive from "../public/recordings/sepolia-rebalance.json";
import type { ActivityRow } from "../lib/pair-activity";
import { rebalanceReceipt } from "../lib/rebalance-receipt";
import { txUrl } from "../lib/chain";

test("the pinned public receipt reconciles its decoded logs with the three canonical transactions", () => {
  expect(archive.chainId).toBe(1301);
  expect(archive.assets.map(asset => asset.symbol)).toEqual(["VDB", "VDA"]);
  const [open, fill, settlement] = archive.transactions;
  expect(archive.transactions).toHaveLength(3);
  const order = rebalanceReceipt(archive.rows as unknown as ActivityRow[]);
  expect(open!.hash).toBe(order!.opened.txHash);
  expect([fill!.hash]).toEqual(order!.fills.map(row => row.txHash));
  expect(settlement!.hash).toBe(order!.settlement!.txHash);
  expect(order?.opened.args.flowId).toBe(archive.flowId);
  expect(order?.opened.args.sellToken0).toBe(false);
  expect(order?.opened.args.amount).toBe("2000000000000000000");
  expect(archive.signedOrder.minBuyAmount).toBe("1990199019901990199");
  expect(order?.settlement?.args.nonce).toBe(archive.signedOrder.nonce);
  expect(archive.signedOrder.sellAmount).toBe(order!.opened.args.amount as string);
  expect(order?.publicSold).toBe(249249855290639131n);
  expect(order?.publicBought).toBe(250000000000000000n);
  expect(order?.settlement?.args.residualSell).toBe("1750750144709360869");
  for (const tx of archive.transactions) {
    expect(tx.status).toBe("success");
    expect(tx.blockHash).toMatch(/^0x[\da-f]{64}$/);
    expect(tx.explorerUrl).toBe(txUrl(tx.hash));
  }
  for (const row of archive.rows) {
    expect(archive.transactions.find(tx => tx.hash === row.txHash)?.blockNumber).toBe(row.blockNumber);
    expect(row.vault).toBe(archive.vault);
    const emitter = row.event === "OrderFilled" ? archive.hook
      : row.event === "FlowOpened" || row.event === "FlowClosed" ? archive.vault : archive.clearinghouse;
    expect(row.emitter.toLowerCase()).toBe(emitter.toLowerCase());
  }
});
