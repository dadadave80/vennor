import type { ActivityRow } from "./pair-activity";

export type RebalanceReceipt = {
  opened: ActivityRow;
  fills: ActivityRow[];
  publicSold: bigint;
  publicBought: bigint;
  settlement?: ActivityRow;
};

/** The first reconciled order in this public history, or the most recently opened order still resting. */
export function rebalanceReceipt(rows: readonly ActivityRow[]): RebalanceReceipt | null {
  const ordered = [...rows].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const resting = new Map<string, RebalanceReceipt>();
  for (const row of ordered) {
    if (!row.vault) continue;
    const vault = row.vault.toLowerCase();
    if (row.event === "FlowOpened") {
      resting.delete(vault);
      resting.set(vault, { opened: row, fills: [], publicSold: 0n, publicBought: 0n });
      continue;
    }
    const order = resting.get(vault);
    if (!order) continue;
    if (row.event === "OrderFilled") {
      order.fills.push(row);
      order.publicSold += BigInt(String(row.args.sold));
      order.publicBought += BigInt(String(row.args.bought));
    }
    if (row.event !== "FlowClosed") continue;
    resting.delete(vault);
    if (row.args.flowId !== order.opened.args.flowId || order.publicSold <= 0n ||
      String(order.publicSold) !== row.args.sold || String(order.publicBought) !== row.args.bought) continue;

    const sameTx = ordered.filter(log => log.txHash === row.txHash && log.vault?.toLowerCase() === vault && log.logIndex > row.logIndex);
    // Closing an order can also cancel it. Require the clearinghouse to credit these fills in the solver's batch.
    const credit = sameTx.find(log => log.event === "FlowSettled" && log.args.flowSell === row.args.sold && log.args.flowBuy === row.args.bought);
    if (!credit) continue;
    const batch = sameTx.filter(log => log.args.batchId === credit.args.batchId);
    const settlement = batch.find(log => log.event === "VaultSettled");
    if (!settlement || !batch.some(log => log.event === "SingleSettled")) continue;
    const residual = BigInt(String(settlement.args.residualSell));
    if (residual > 0n && order.publicSold + residual === BigInt(String(order.opened.args.amount))) {
      return { ...order, settlement };
    }
  }
  return [...resting.values()].pop() ?? null;
}
