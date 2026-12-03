import { expect, test } from "bun:test";
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  getAddress,
  maxUint128,
  parseAbi,
  parseAbiParameters,
  type TransactionReceipt,
} from "viem";
import { validateDeploymentManifest, vennorHookAbi, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/1301/flow-workspace.json";
import {
  approvalStep,
  parseSwapAmount,
  poolLiquiditySlot,
  swapCalldata,
  swapMinimum,
  tradeOutcome,
} from "../lib/trader";

const validated = validateDeploymentManifest(manifest);
if (!validated.ok) throw Error("Invalid fixture");
const d: VerifiedDeployment = {
  ...validated.value,
  blockNumber: 1n,
  verifiedBlockHash: validated.value.blockHash,
  domain: {
    name: "VennorClearinghouse",
    version: "1",
    chainId: 1301n,
    verifyingContract: validated.value.clearinghouse,
  },
};
const account = "0x0000000000000000000000000000000000000002";
test("2.1.2 router commits to the exact pool, positive minimum and expiry in both swap directions", () => {
  const router = parseAbi(["function execute(bytes commands,bytes[] inputs,uint256 deadline) payable"]);
  for (const zeroForOne of [true, false]) {
    const swap = decodeFunctionData({ abi: router, data: swapCalldata(d, zeroForOne, 100n, 98n, 123n) });
    expect(swap.args[0]).toBe("0x10");
    expect(swap.args[2]).toBe(123n);
    const [actions, params] = decodeAbiParameters(parseAbiParameters("bytes,bytes[]"), swap.args[1][0]);
    expect(actions).toBe("0x060c0f");
    const [values] = decodeAbiParameters(
      parseAbiParameters("((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)"),
      params[0],
    );
    expect(values[0].map(String).map((x) => x.toLowerCase())).toEqual(
      [d.currencies[0], d.currencies[1], String(d.fee), String(d.tickSpacing), d.hook].map((x) =>
        x.toLowerCase()
      ),
    );
    expect(values.slice(1)).toEqual([zeroForOne, 100n, 98n, 0n, "0x"]);
    expect(decodeAbiParameters(parseAbiParameters("address,uint256"), params[1])).toEqual([
      getAddress(d.currencies[zeroForOne ? 0 : 1]),
      100n,
    ]);
    expect(decodeAbiParameters(parseAbiParameters("address,uint256"), params[2])).toEqual([
      getAddress(d.currencies[zeroForOne ? 1 : 0]),
      98n,
    ]);
  }
  expect(() => swapCalldata(d, true, 1n, 0n, 123n)).toThrow();
  expect(() => swapCalldata(d, true, maxUint128 + 1n, 1n, 123n)).toThrow();
});
test("small quotes retain at least the stated minimum and exact authorizations stay valid through expiry", () => {
  expect(swapMinimum(1n)).toBe(1n);
  expect(swapMinimum(199n)).toBe(199n);
  expect(swapMinimum(1000n)).toBe(995n);
  expect(() => swapMinimum(0n)).toThrow();
  expect(approvalStep({ allowance: 0n, permit: [999n, 500, 0] }, 100n, 300n)).toBe("token");
  expect(approvalStep({ allowance: 100n, permit: [100n, 299, 0] }, 100n, 300n)).toBe("permit");
  expect(approvalStep({ allowance: 100n, permit: [100n, 300, 0] }, 100n, 300n)).toBe("swap");
});
test("receipt attributes vault sales only at the verified hook and shows only transfers to the trader", () => {
  const vault = d.vaults[0].vault;
  const fill = {
    address: d.hook,
    topics: encodeEventTopics({ abi: vennorHookAbi, eventName: "OrderFilled", args: { vault } }),
    data: encodeAbiParameters(parseAbiParameters("uint256,uint256"), [96n, 100n]),
  };
  const transfer = {
    address: d.currencies[1],
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: d.manager, to: account },
    }),
    data: encodeAbiParameters(parseAbiParameters("uint256"), [98n]),
  };
  const unrelated = {
    ...transfer,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: d.manager, to: vault },
    }),
  };
  const receipt = {
    logs: [fill, { ...fill, address: d.manager }, transfer, unrelated],
  } as unknown as TransactionReceipt;
  expect(tradeOutcome(receipt, d, account, true)).toEqual({
    received: 98n,
    fills: [{ vault: getAddress(vault), sold: 96n, bought: 100n }],
  });
  expect(tradeOutcome({ ...receipt, logs: [] } as TransactionReceipt, d, account, true).fills).toHaveLength(
    0,
  );
});
test("typed amounts give a reason for each way they can be wrong", () => {
  expect(parseSwapAmount(" 1.5 ", 18)).toEqual({ atoms: 1_500_000_000_000_000_000n });
  expect(parseSwapAmount("abc", 18)).toEqual({ problem: "Enter a positive decimal amount." });
  expect(parseSwapAmount("1.", 18)).toEqual({ problem: "Enter a positive decimal amount." });
  expect(parseSwapAmount("0", 18)).toEqual({ problem: "Enter an amount greater than zero." });
  expect(parseSwapAmount("0.000", 18)).toEqual({ problem: "Enter an amount greater than zero." });
  expect(parseSwapAmount("1." + "1".repeat(20), 18)).toEqual({ problem: "Use at most 18 decimal places." });
  expect(parseSwapAmount("1.5", 0)).toEqual({ problem: "This token has no decimal places." });
});
test("liquidity is read from the PoolManager slot of the verified pool", () => {
  expect(poolLiquiditySlot(d)).toBe("0x7d6febfd0aa67e6402d69aa53878dfb3adf03bf74e002e218ca136c47aa7187e");
  expect(poolLiquiditySlot({ ...d, fee: d.fee + 1 })).not.toBe(poolLiquiditySlot(d));
});

test("price impact compares the quote's rate with a thousandth-size reference quote", async () => {
  const { priceImpactBps, swapRate } = await import("../lib/trader");
  expect(priceImpactBps({ amountIn: 1000n, output: 940n, reference: { amountIn: 1n, output: 1n } })).toBe(600n);
  expect(priceImpactBps({ amountIn: 1000n, output: 1000n, reference: { amountIn: 1n, output: 1n } })).toBe(0n);
  expect(priceImpactBps({ amountIn: 1000n, output: 1000n })).toBeUndefined();
  expect(swapRate(2n * 10n ** 18n, 10n ** 18n, 18)).toBe(5n * 10n ** 17n);
});
