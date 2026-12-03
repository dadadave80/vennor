import { expect, test } from "bun:test";
import {
  type Address, domainSeparator, encodeAbiParameters, encodeEventTopics, encodeFunctionData,
  erc20Abi, getAbiItem, type Hash, keccak256, parseAbiParameters, type TransactionReceipt,
} from "viem";
import {
  pairClearinghouseAbi, toRuntimeIntent, validateDeploymentManifest, type VerifiedDeployment,
} from "@vennor/sdk";
import manifest from "../../deployments/1301/flow-workspace.json";
import { findExternalSettlement, reconcileExternalSettlement } from "../lib/external-solver";

const manifestResult = validateDeploymentManifest(manifest);
if (!manifestResult.ok) throw Error("Invalid deployment fixture.");
const m = manifestResult.value;
const domain = { name: "VennorClearinghouse", version: "1", chainId: BigInt(m.chainId), verifyingContract: m.clearinghouse } as const;
const d: VerifiedDeployment = { ...m, domain, blockNumber: 20n, verifiedBlockHash: m.blockHash };
const vault = d.vaults[0].vault;
const rfq = { intent: {
  vault, poolId: d.poolId, policyHash: d.vaults[0].policyHash, positionEpoch: "1", nonce: "3",
  validAfter: "10", deadline: "90", lower: -600, upper: 600, sellToken0: true, sellAmount: "100",
  minBuyAmount: "100", minLiquidity: "1", minPriceWad: "1", maxPriceWad: "1000000000000000000",
  maxActionCostQuote: "10", maxExplicitFeeQuote: "0",
} };
const solver: Address = "0x0000000000000000000000000000000000000011";
const relayer: Address = "0x0000000000000000000000000000000000000022";
const quote = { solver, remainingSell: "100", offeredBuy: "105" } as const;
const intent = toRuntimeIntent(rfq.intent), plan = { residualBuy: 105n, feeQuote: 0n };
const inputs = getAbiItem({ abi: pairClearinghouseAbi, name: "executeSingle" }).inputs;
// Encode the callback data independently, following PairClearinghouse.executeSingle.
const batchId = keccak256(encodeAbiParameters(
  [{ type: "uint8" }, { type: "bytes32" }, inputs[0], inputs[2], { type: "address" }],
  [1, domainSeparator({ domain }), intent, plan, solver],
));
const metadata = { blockHash: m.blockHash, blockNumber: 20n, transactionIndex: 1, transactionHash: m.buildId, removed: false };
type Log = TransactionReceipt["logs"][number];
function transfer(token: Address, from: Address, to: Address, amount: bigint, logIndex: number): Log {
  return {
    ...metadata, address: token, logIndex,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) as Log["topics"],
    data: encodeAbiParameters([{ type: "uint256" }], [amount]),
  };
}
const transfers = [transfer(m.currencies[1], solver, vault, 105n, 9), transfer(m.currencies[0], vault, solver, 100n, 10)];
const leg: Log = {
  ...metadata, address: m.clearinghouse, logIndex: 11,
  topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "VaultSettled", args: { batchId, vault } }) as Log["topics"],
  data: encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint128"),
    [3n, 100n, 0n, 0n, 100n, 105n, 0n, 0n, 100n, 0n, 0n, 105n, 1n]),
};
const completion: Log = {
  ...metadata, address: m.clearinghouse, logIndex: 12,
  topics: encodeEventTopics({ abi: pairClearinghouseAbi, eventName: "SingleSettled", args: { batchId, vault, solver } }) as Log["topics"],
  data: encodeAbiParameters([{ type: "uint256" }], [10n ** 18n]),
};
const receipt = { ...metadata, status: "success" as const, logs: [...transfers, leg, completion] };
const forwarded = { ...metadata, to: solver, from: relayer, input: "0xabcd", hash: metadata.transactionHash } as const;
const direct = { ...forwarded, to: d.clearinghouse, from: solver, input: encodeFunctionData({
  abi: pairClearinghouseAbi, functionName: "executeSingle", args: [intent, "0x1234", plan],
}) };

test("a forwarded settlement is attributed to the committing solver, independently of the relayer", () => {
  const checked = reconcileExternalSettlement(d, rfq, quote, forwarded, receipt);
  expect(checked.paidBuy).toBe("105");
  expect(reconcileExternalSettlement(d, rfq, quote, direct, receipt)).toEqual(checked);
  expect(() => reconcileExternalSettlement(d, rfq, quote, { ...direct, from: relayer }, receipt)).toThrow();
  expect(() => reconcileExternalSettlement(d, rfq, quote, { ...direct, input: (direct.input + "00") as Hash }, receipt)).toThrow();
  expect(() => reconcileExternalSettlement(d, rfq, { ...quote, solver: relayer }, forwarded, receipt)).toThrow();
  expect(() => reconcileExternalSettlement(d, { intent: { ...rfq.intent, lower: -660 } }, quote, forwarded, receipt)).toThrow();
  expect(() => reconcileExternalSettlement(d, rfq, { ...quote, offeredBuy: "106" }, forwarded, receipt)).toThrow();
});

test("forwarded confirmation requires one trusted settlement and both vault transfers before its conclusion", () => {
  const check = (logs: Log[]) => reconcileExternalSettlement(d, rfq, quote, forwarded, { ...receipt, logs });
  for (const logs of [
    [...transfers, leg, { ...completion, address: solver }],
    [...receipt.logs, { ...completion, logIndex: 13 }],
    [transfers[1], leg, completion],
    [transfers[1], leg, completion, { ...transfers[0], logIndex: 13 }],
    [{ ...transfers[0], transactionHash: m.blockHash }, transfers[1], leg, completion],
  ]) expect(() => check(logs)).toThrow();
});

test("the curator finds the solver's settlement by the batch id its quote commits to, within the last 1,000 blocks", async () => {
  const asked: { args?: { batchId?: string }; fromBlock?: bigint; toBlock?: bigint; address?: string }[] = [];
  const client = {
    getBlockNumber: async () => 5_000n,
    getLogs: async (query: (typeof asked)[number]) => {
      asked.push(query);
      return query.args?.batchId === batchId ? [{ transactionHash: m.buildId }] : [];
    },
  };
  expect(await findExternalSettlement(client as never, d, rfq, quote, 4_900n)).toBe(m.buildId as Hash);
  expect(asked[0]).toMatchObject({ address: d.clearinghouse, fromBlock: 4_900n, toBlock: 5_000n });
  await findExternalSettlement(client as never, d, rfq, quote, 10n);
  expect(asked[1]!.fromBlock).toBe(4_001n);
  expect(await findExternalSettlement(client as never, d, rfq, { ...quote, offeredBuy: "106" }, 4_900n)).toBeNull();
});
