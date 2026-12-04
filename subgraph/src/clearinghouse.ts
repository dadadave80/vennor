import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import { BatchSettled, SingleSettled, VaultSettled } from "../generated/PairClearinghouse/PairClearinghouse";
import { Settlement, SettlementLeg } from "../generated/schema";
import { ensurePair, eventId, setProvenance, settlementId } from "./common";

export function handleVaultSettled(event: VaultSettled): void {
  const pair = ensurePair(event.address, "clearinghouse");
  const params = event.params;
  const leg = new SettlementLeg(eventId(event.transaction.hash, event.logIndex));
  leg.settlement = settlementId(pair.id, params.batchId);
  leg.vault = params.vault;
  leg.nonce = params.nonce;
  leg.sold = params.sold;
  leg.matchedSell = params.matchedSell;
  leg.matchedBuy = params.matchedBuy;
  leg.residualSell = params.residualSell;
  leg.residualBuy = params.residualBuy;
  leg.explicitFeeQuote = params.explicitFeeQuote;
  leg.chargedCostQuote = params.chargedCostQuote;
  leg.before0 = params.before0;
  leg.before1 = params.before1;
  leg.after0 = params.after0;
  leg.after1 = params.after1;
  leg.liquidity = params.liquidity;
  setProvenance(leg, event);
  leg.save();
}

function settlementHeader(
  event: ethereum.Event, batchId: Bytes, solver: Address, priceWad: BigInt, mode: string
): Settlement {
  const pair = ensurePair(event.address, "clearinghouse");
  const settlement = new Settlement(settlementId(pair.id, batchId));
  settlement.pair = pair.id;
  settlement.batchId = batchId;
  settlement.mode = mode;
  settlement.solver = solver;
  settlement.priceWad = priceWad;
  setProvenance(settlement, event);
  return settlement;
}

export function handleBatchSettled(event: BatchSettled): void {
  const params = event.params;
  const settlement = settlementHeader(event, params.batchId, params.solver, params.priceWad, "PAIRED");
  settlement.matched0 = params.matched0;
  settlement.matched1 = params.matched1;
  settlement.crossingEnabled = params.crossingEnabled;
  settlement.save();
}

export function handleSingleSettled(event: SingleSettled): void {
  const params = event.params;
  settlementHeader(event, params.batchId, params.solver, params.priceWad, "SINGLE").save();
}
