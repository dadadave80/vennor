import { type Address, decodeEventLog, erc20Abi, toEventSelector, type TransactionReceipt } from "viem";
import type { DeploymentManifest } from "./deployment";
import type { SettlementReceipt } from "./receipt";

const transfer = toEventSelector("Transfer(address,address,uint256)");

/** Match vault transfers by currency, endpoints and multiplicity, optionally before VaultSettled. */
export function settlementTransfersMatch(
  deployment: DeploymentManifest,
  logs: TransactionReceipt["logs"],
  receipt: SettlementReceipt,
  sellToken0: readonly boolean[],
  beforeLogIndex?: number,
): boolean {
  if (sellToken0.length !== receipt.legs.length) return false;
  const solver = receipt.solver.toLowerCase(), manager = deployment.manager.toLowerCase();
  const vaults = new Set(receipt.legs.map((leg) => leg.vault.toLowerCase()));
  if (vaults.has(solver) || solver === manager) return false;
  const tokens = deployment.currencies.map((token) => token.toLowerCase());
  const outstanding = new Map<string, number>();
  function key(token: string, from: string, to: string, amount: bigint) {
    return [token.toLowerCase(), from.toLowerCase(), to.toLowerCase(), String(amount)].join("/");
  }
  function expect(token: string, from: Address, to: Address, amount: bigint) {
    if (amount === 0n) return;
    const movement = key(token, from, to, amount);
    outstanding.set(movement, (outstanding.get(movement) ?? 0) + 1);
  }
  for (const [i, leg] of receipt.legs.entries()) {
    const sold = tokens[sellToken0[i] ? 0 : 1]!, bought = tokens[sellToken0[i] ? 1 : 0]!;
    if (leg.matchedSell > 0n) {
      const peer = receipt.legs[1 - i];
      if (!peer) return false;
      expect(sold, leg.vault, peer.vault, leg.matchedSell);
    }
    expect(bought, receipt.solver, leg.vault, leg.residualBuy);
    expect(sold, leg.vault, receipt.solver, leg.residualSell);
    expect(tokens[1]!, leg.vault, receipt.solver, leg.explicitFeeQuote);
  }
  for (const log of logs) {
    const token = log.address.toLowerCase();
    if (!tokens.includes(token) || log.topics[0] !== transfer) continue;
    let movement;
    try {
      movement = decodeEventLog({
        abi: erc20Abi,
        eventName: "Transfer",
        topics: log.topics,
        data: log.data,
        strict: true,
      }).args;
    } catch {
      return false;
    }
    const from = movement.from.toLowerCase(), to = movement.to.toLowerCase();
    if (!vaults.has(from) && !vaults.has(to)) continue;
    // The vault separately withdraws and reinstalls liquidity through the verified native manager.
    if (from === manager || to === manager) continue;
    if (beforeLogIndex !== undefined && (log.logIndex === null || log.logIndex >= beforeLogIndex)) return false;
    const id = key(token, from, to, movement.value), count = outstanding.get(id);
    if (!count) return false;
    if (count === 1) outstanding.delete(id);
    else outstanding.set(id, count - 1);
  }
  return outstanding.size === 0;
}
