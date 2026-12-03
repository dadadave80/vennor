import archive from "../public/workspace/rebalance/evidence.json";
import { amountAtoms } from "./lp";

export const sellAsset = archive.assets[archive.signedOrder.sellToken0 ? 0 : 1]!;
export const buyAsset = archive.assets[archive.signedOrder.sellToken0 ? 1 : 0]!;
export const orderAmount = BigInt(archive.signedOrder.sellAmount);
const unit = 10n ** BigInt(sellAsset.decimals);
const fill = archive.rows.find(row => row.event === "OrderFilled")!.args;
const residual = archive.rows.find(row => row.event === "VaultSettled")!.args;
const publicSold = BigInt(fill.sold!), publicBought = BigInt(fill.bought!);
const solverSold = BigInt(residual.residualSell!), solverBought = BigInt(residual.residualBuy!);
export const recordedFillBps = Number((publicSold * 10_000n + orderAmount / 2n) / orderAmount);
export const publicPrice = publicBought * unit / publicSold;
export const solverPrice = solverBought * unit / solverSold;

export function compareRebalance(fillBps: number, immediatePrice: string) {
  if (!Number.isInteger(fillBps) || fillBps < 0 || fillBps > 10_000) throw new RangeError("Fill must be between 0 and 100%.");
  // The slider rounds the recorded share to basis points; that stop reproduces the mined quantities exactly.
  const soldToPublic = fillBps === recordedFillBps ? publicSold : orderAmount * BigInt(fillBps) / 10_000n;
  const soldToSolver = orderAmount - soldToPublic;
  const waitProceeds = soldToPublic * publicBought / publicSold + soldToSolver * solverBought / solverSold;
  let nowProceeds: bigint | null = null;
  try {
    nowProceeds = orderAmount * amountAtoms(immediatePrice.trim(), buyAsset.decimals) / unit;
  } catch {
    // Leave the assumption editable while the visitor enters a positive price.
  }
  return { publicSold: soldToPublic, solverSold: soldToSolver, waitProceeds, nowProceeds };
}
