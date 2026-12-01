import { expect, test } from "bun:test";
import { openSession, walletMessage } from "../lib/client";
import { workspaceDeployment } from "../lib/deployment";
import type { EIP1193Provider } from "viem";
test("an unrecognized wallet network cannot reach deployment reads or signing", async () => {
  const methods: string[] = [], config = await workspaceDeployment();
  const provider = {
    request: async ({ method }: { method: string }) => {
      methods.push(method);
      return method === "eth_accounts" ? [config.manifest.vaults[0].curator] : "0x1";
    },
  } as EIP1193Provider;
  await expect(openSession(provider, config, false)).rejects.toThrow("Switch to chain");
  expect(methods).toEqual(["eth_accounts", "eth_chainId"]);
});
test("wallet rejection retains its meaning through wrapped provider errors", () => {
  expect(walletMessage({ cause: { cause: { code: 4001 } } })).toBe("Request cancelled.");
  expect(walletMessage(new Error("Invalid deployment"))).toBe("Invalid deployment");
});

test("settlement, flow and exit sends carry the SDK margin over a fresh estimate of the same call", async () => {
  const { sendWithMargin } = await import("../lib/client");
  const { withGasMargin } = await import("@vennor/sdk");
  const tx = {
    account: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    chain: null,
    to: "0x2269B97D8d3213308c995736E5B159294358C413",
    data: "0xb8f7a665",
  } as const;
  const estimated: unknown[] = [], sent: unknown[] = [];
  const hash = await sendWithMargin(
    { estimateGas: async (args: unknown) => (estimated.push(args), 905_691n) } as never,
    { sendTransaction: async (args: unknown) => (sent.push(args), "0x01") } as never,
    tx,
  );
  expect(hash).toBe("0x01");
  expect(estimated).toEqual([{ account: tx.account, to: tx.to, data: tx.data }]);
  expect(sent).toEqual([{ ...tx, gas: withGasMargin(905_691n) }]);
  expect(withGasMargin(905_691n)).toBeGreaterThan(907_055n);
});
