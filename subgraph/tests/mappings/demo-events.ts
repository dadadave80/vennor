import { Address, BigInt, Bytes, DataSourceContext, ethereum } from "@graphprotocol/graph-ts";
import { dataSourceMock, newMockEvent } from "matchstick-as/assembly/index";
import { BatchSettled, SingleSettled, VaultSettled } from "../../generated/PairClearinghouse/PairClearinghouse";
import { Rebalanced } from "../../generated/WorkspaceRebalancer/WorkspaceRebalancer";

// The values below are decoded from fixtures/demo-run.json.
export const clearinghouse = Address.fromString("0xa020ca9bd75b00db22334dec47ec1e433c45e311");
export const runner = Address.fromString("0xb3a4cd20f9457d7db4309ef1fc1fff94c9e9ccb3");
export const vaultA = Address.fromString("0xa5298eff1fb501f425874b2b43d0334038c3753a");
export const vaultB = Address.fromString("0x6fa155d9c6c3768498ed7b39254a69ebbc03af0c");
export const caller = Address.fromString("0xdadada4e8038641212262fd94e816d4a57cdc751");
export const transactionHash = Bytes.fromHexString("0xf9d315bcca73909c39f70fbd594f82af7f1df60b79d8084a9bc460d76600db88");
export const blockHash = Bytes.fromHexString("0xfce1acde510295881533ac4f8ffadc854a3fc6c0abcc78cb492f15c0db1c881c");
export const batchId = Bytes.fromHexString("0x415b5241a0ac42ecf49a6e80a220445ac4024981b22d248a14f742e3966f266b");
export const blockNumber = BigInt.fromI32(69473992);
export const manifestHash = Bytes.fromHexString("0xdfbc1b7652a012beac448ea9c2236abd11036fd257243f786a500d831ae83dc3");
export const sourceRevision = "c6eaee7492e5628223ba1349c2d3c236ca7922c2";

export const legFields = [
  "nonce", "sold", "matchedSell", "matchedBuy", "residualSell", "residualBuy", "explicitFeeQuote",
  "chargedCostQuote", "before0", "before1", "after0", "after1", "liquidity",
];

export const legAAmounts = [
  "1", "100000000000000000", "100000000000000000", "100000000000000000", "0", "0", "0", "2",
  "999999999999999999", "999999999999999999", "899999999999999998", "1099999999999999998", "15455249492579254084",
];

export const legBAmounts = [
  "1", "100000000000000000", "100000000000000000", "100000000000000000", "0", "0", "0", "2",
  "999999999999999999", "999999999999999999", "1099999999999999998", "899999999999999998", "15455249492579254084",
];

export function useDemoContext(emitter: Address, configHash: Bytes = manifestHash): void {
  const context = new DataSourceContext();
  context.setBigInt("chainId", BigInt.fromI32(1301));
  context.setBytes("manifestHash", configHash);
  context.setString("sourceRevision", sourceRevision);
  context.setBytes("clearinghouse", clearinghouse);
  context.setBytes("runner", runner);
  context.setBytes("vaultA", vaultA);
  context.setBytes("vaultB", vaultB);
  context.setBigInt("startBlock", BigInt.fromI32(69472428));
  dataSourceMock.setAddressAndContext(emitter.toHexString(), context);
}

function eventAt(emitter: Address, index: i32): ethereum.Event {
  const event = newMockEvent();
  event.address = emitter;
  event.block.number = blockNumber;
  event.block.hash = blockHash;
  event.block.timestamp = BigInt.fromI32(1796326420);
  event.transaction.hash = transactionHash;
  event.transaction.from = caller;
  event.transaction.to = runner;
  event.logIndex = BigInt.fromI32(index);
  return event;
}

function uint(name: string, amount: string): ethereum.EventParam {
  return new ethereum.EventParam(name, ethereum.Value.fromUnsignedBigInt(BigInt.fromString(amount)));
}

export function demoLeg(vault: Address, index: i32, amounts: string[]): VaultSettled {
  const event = changetype<VaultSettled>(eventAt(clearinghouse, index));
  event.parameters = [
    new ethereum.EventParam("batchId", ethereum.Value.fromFixedBytes(batchId)),
    new ethereum.EventParam("vault", ethereum.Value.fromAddress(vault)),
  ];
  for (let index = 0; index < legFields.length; index++) {
    event.parameters.push(uint(legFields[index], amounts[index]));
  }
  return event;
}

export function demoBatch(): BatchSettled {
  const event = changetype<BatchSettled>(eventAt(clearinghouse, 26));
  event.parameters = [
    new ethereum.EventParam("batchId", ethereum.Value.fromFixedBytes(batchId)),
    new ethereum.EventParam("solver", ethereum.Value.fromAddress(runner)),
    uint("priceWad", "1000000000000000000"),
    uint("matched0", "100000000000000000"),
    uint("matched1", "100000000000000000"),
    new ethereum.EventParam("crossingEnabled", ethereum.Value.fromBoolean(true)),
  ];
  return event;
}

export function singleSettlement(): SingleSettled {
  const event = changetype<SingleSettled>(eventAt(clearinghouse, 26));
  event.parameters = [
    new ethereum.EventParam("batchId", ethereum.Value.fromFixedBytes(batchId)),
    new ethereum.EventParam("vault", ethereum.Value.fromAddress(vaultA)),
    new ethereum.EventParam("solver", ethereum.Value.fromAddress(runner)),
    uint("priceWad", "1000000000000000000"),
  ];
  return event;
}

export function demoRebalanced(initiator: Address, soldToken0: bool, index: i32): Rebalanced {
  const event = changetype<Rebalanced>(eventAt(runner, index));
  event.parameters = [
    new ethereum.EventParam("caller", ethereum.Value.fromAddress(initiator)),
    new ethereum.EventParam("batchId", ethereum.Value.fromFixedBytes(batchId)),
    new ethereum.EventParam("vaultASoldToken0", ethereum.Value.fromBoolean(soldToken0)),
  ];
  return event;
}
