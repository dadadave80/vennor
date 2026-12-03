import { expect, test } from "bun:test";
import { encodeErrorResult } from "viem";
import { dripState, faucetAbi } from "../lib/faucet";

const faucet = "0x2269B97D8d3213308c995736E5B159294358C413";
const account = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const amounts = [5n * 10n ** 18n, 5n * 10n ** 18n, 0n] as const;
const client = (nextAt: bigint, simulate: () => Promise<unknown>) =>
  ({
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "amounts" ? amounts : nextAt),
    simulateContract: simulate,
  }) as never;
const empty = () => {
  const data = encodeErrorResult({ abi: faucetAbi, errorName: "FaucetEmpty" });
  return Promise.reject(Object.assign(new Error("reverted"), { raw: data, data }));
};

test("a wallet that never dripped is ready", async () => {
  const s = await dripState(client(0n, async () => ({})), faucet, account, 1_000n);
  expect(s).toEqual({
    ready: true,
    empty: false,
    nextAt: 0n,
    amounts: { token0Amount: amounts[0], token1Amount: amounts[1], ethAmount: 0n },
  });
});

test("a wallet inside its cooldown reports the onchain next drip without simulating", async () => {
  let simulated = false;
  const s = await dripState(client(5_000n, async () => ((simulated = true), {})), faucet, account, 1_000n);
  expect(s.ready).toBe(false);
  expect(s.empty).toBe(false);
  expect(s.nextAt).toBe(5_000n);
  expect(simulated).toBe(false);
});

test("an empty faucet is not ready and is distinguished from a cooldown", async () => {
  const s = await dripState(client(0n, empty), faucet, account, 1_000n);
  expect(s.ready).toBe(false);
  expect(s.empty).toBe(true);
});

test("an unrelated simulation failure is not hidden", async () => {
  await expect(dripState(client(0n, () => Promise.reject(new Error("rpc down"))), faucet, account, 1_000n)).rejects.toThrow("rpc down");
});

const revert = (errorName: "DripCooldown" | "EoaOnly", args?: readonly [bigint]) => () => {
  const data = encodeErrorResult({ abi: faucetAbi, errorName, args } as never);
  return Promise.reject(Object.assign(new Error("reverted"), { cause: { data } }));
};

test("a cooldown revert at the clock boundary reports cooling down with the revert's next drip", async () => {
  const s = await dripState(client(900n, revert("DripCooldown", [1_500n])), faucet, account, 1_000n);
  expect(s.ready).toBe(false);
  expect(s.empty).toBe(false);
  expect(s.nextAt).toBe(1_500n);
});

test("a smart-contract wallet is a known blocked state", async () => {
  const s = await dripState(client(0n, revert("EoaOnly")), faucet, account, 1_000n);
  expect(s.ready).toBe(false);
  expect(s.empty).toBe(false);
  expect(s.eoaOnly).toBe(true);
});
