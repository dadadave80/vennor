import { expect, test } from "bun:test";
import { type Address, encodeErrorResult } from "viem";
import { errorAbi } from "../lib/errors";
import { quotePreview } from "../lib/trader";

const d: Parameters<typeof quotePreview>[1] = {
  hook: "0x0000000000000000000000000000000000000a01",
  currencies: ["0x0000000000000000000000000000000000000b01", "0x0000000000000000000000000000000000000b02"] satisfies [Address, Address],
  decimals: [18, 6],
  fee: 3000,
  tickSpacing: 60,
};

function client(options: { open?: boolean; openingReady?: boolean; quote?: () => unknown } = {}) {
  const calls = { simulate: 0, read: [] as string[] };
  const mock = {
    getBlock: async () => ({ number: 100n }),
    readContract: async ({ functionName }: { functionName: string }) => {
      calls.read.push(functionName);
      if (functionName === "mark") return [0, 0, 100, options.open ?? true];
      return functionName === "symbol" ? "SYM" : 0n;
    },
    simulateContract: async () => {
      calls.simulate++;
      if (options.open === false && !options.openingReady) {
        throw Object.assign(Error("reverted"), { data: encodeErrorResult({ abi: errorAbi, errorName: "PoolNotOpen" }) });
      }
      if (options.quote) return options.quote();
      return { result: [1_500_000n, 0n] };
    },
  };
  return { mock: mock as never, calls };
}

test("invalid input is a 400 with a reason and never reads the chain", async () => {
  const { mock, calls } = client();
  const cases: [string | null, string | null, string][] = [
    ["2", "1", "Choose which token to sell."],
    [null, "1", "Choose which token to sell."],
    ["0", "abc", "Enter a positive decimal amount."],
    ["0", "", "Enter a positive decimal amount."],
    ["0", "0", "Enter an amount greater than zero."],
    ["0", "0.0", "Enter an amount greater than zero."],
    ["0", "1." + "1".repeat(20), "Use at most 18 decimal places."],
    ["1", "1.1234567", "Use at most 6 decimal places."],
    ["0", "1000001", "Previews are limited to 1,000,000 tokens."],
    ["1", "99999999999999999999999999999999999999999", "Previews are limited to 1,000,000 tokens."],
  ];
  for (const [sell, amount, error] of cases) {
    expect(await quotePreview(mock, d, sell, amount)).toEqual({ status: 400, body: { error } });
  }
  expect(calls.read).toEqual([]);
  expect(calls.simulate).toBe(0);
});

test("a ready pair can quote the swap that opens trading", async () => {
  const { mock } = client({ open: false, openingReady: true });
  expect((await quotePreview(mock, d, "0", "1")).body).toHaveProperty("amountOut", "1.5");
});

test("the quote reports the hook's opening gate when the vaults are not ready", async () => {
  const { mock } = client({ open: false });
  expect(await quotePreview(mock, d, "0", "1")).toEqual({
    status: 200, body: { error: "Trading has not opened on this pair yet." },
  });
});

test("an open pair returns the quoted output in the output token's units", async () => {
  const { mock, calls } = client();
  expect(await quotePreview(mock, d, "0", " 2.5 ")).toEqual({
    status: 200,
    body: { amountOut: "1.5", symbolIn: "SYM", symbolOut: "SYM", blockNumber: "100" },
  });
  expect(calls.simulate).toBe(1);
});

test("a decoded quoter revert is reported in plain words, an unexplained failure propagates", async () => {
  const depth = client({
    quote: () => {
      throw Object.assign(Error("reverted"), { data: encodeErrorResult({ abi: errorAbi, errorName: "LiquidityExhausted" }) });
    },
  });
  expect(await quotePreview(depth.mock, d, "0", "1")).toEqual({
    status: 200,
    body: { error: "This swap is larger than the pool's in-range depth. Try a smaller amount." },
  });
  const down = client({
    quote: () => {
      throw Error("fetch failed");
    },
  });
  await expect(quotePreview(down.mock, d, "0", "1")).rejects.toThrow("fetch failed");
});
