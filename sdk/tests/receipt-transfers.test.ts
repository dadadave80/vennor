import { expect, test } from "bun:test";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type TransactionReceipt,
} from "viem";
import { validateDeploymentManifest } from "../src/deployment";
import type { SettlementLeg, SettlementReceipt } from "../src/receipt";
import { settlementTransfersMatch } from "../src/receipt-transfers";
import manifest from "../../deployments/31337/seeded-pair.json";

function fixture() {
  const deployment = validateDeploymentManifest(manifest);
  if (!deployment.ok) throw Error("invalid-manifest");
  const m = deployment.value, [a, b] = m.vaults.map((v) => v.vault), solver = m.vaults[0].curator;
  const [token0, token1] = m.currencies;
  const leg = (vault: Address): SettlementLeg => ({
    batchId: m.blockHash,
    vault,
    nonce: 1n,
    sold: 30n,
    matchedSell: 30n,
    matchedBuy: 30n,
    residualSell: 0n,
    residualBuy: 0n,
    explicitFeeQuote: 0n,
    chargedCostQuote: 0n,
    before0: 10n,
    before1: 100n,
    after0: 40n,
    after1: 70n,
    liquidity: 1n,
  });
  const r: SettlementReceipt = {
    mode: "paired",
    batchId: m.blockHash,
    matched0: 30n,
    matched1: 30n,
    crossingEnabled: true,
    solver,
    priceWad: 10n ** 18n,
    chainId: m.chainId,
    clearinghouse: m.clearinghouse,
    transactionHash: m.blockHash,
    blockHash: m.blockHash,
    blockNumber: 10n,
    legs: [leg(a!), { ...leg(b!), sold: 35n, residualSell: 5n, residualBuy: 4n, explicitFeeQuote: 5n }],
  };
  function transfer(
    address: Address,
    from: Address,
    to: Address,
    value: bigint,
  ): TransactionReceipt["logs"][number] {
    const topics = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } });
    return {
      address,
      topics: topics as [typeof m.blockHash, typeof m.blockHash, typeof m.blockHash],
      data: encodeAbiParameters([{ type: "uint256" }], [value]),
      blockNumber: 10n,
      blockHash: m.blockHash,
      transactionHash: m.blockHash,
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    };
  }
  const logs = [
    transfer(token0, m.manager, a!, 40n),
    transfer(token0, a!, b!, 30n),
    transfer(token1, b!, a!, 30n),
    transfer(token0, solver, b!, 4n),
    transfer(token1, b!, solver, 5n),
    transfer(token1, b!, solver, 5n),
    transfer(token0, b!, m.manager, 11n),
  ];
  return { m, r, logs, transfer };
}
test("cross, residual and fee transfers reconcile by currency, endpoints, amount and multiplicity", () => {
  const { m, r, logs, transfer } = fixture();
  const check = (ls: typeof logs) => settlementTransfersMatch(m, ls, r, [true, false]);
  expect(check(logs)).toBe(true);
  expect(check(logs.filter((_, i) => i !== 4))).toBe(false);
  expect(check([...logs, logs[4]])).toBe(false);
  expect(check(logs.map((l, i) => i === 1 ? { ...l, address: m.currencies[1] } : l))).toBe(false);
  expect(check([...logs, transfer(m.currencies[0], m.vaults[0].vault, m.oracle, 1n)])).toBe(false);
  expect(check(logs.map((l, i) => i === 3 ? { ...l, data: "0x" } : l))).toBe(false);
});
