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
