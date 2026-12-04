import { expect, test } from "bun:test";
import type { EIP1193Provider } from "viem";
import { switchWalletNetwork } from "../lib/wallets";
import { workspaceRole } from "../lib/workspace-roles";

test("adds only the known network on 4902; a rejected switch never adds a network", async () => {
  const calls: string[] = [];
  const provider = { request: async ({ method }: { method: string }) => {
    calls.push(method);
    if (method === "wallet_switchEthereumChain") throw { code: 4902 };
    if (method === "eth_chainId") return "0x515";
  }, on() {}, removeListener() {} } as EIP1193Provider;
  await switchWalletNetwork(provider, 1301, true);
  expect(calls).toEqual(["wallet_switchEthereumChain", "wallet_addEthereumChain", "eth_chainId"]);
  calls.length = 0;
  await expect(switchWalletNetwork(provider, 1301, false)).rejects.toThrow("local fork");
  expect(calls).toEqual([]);
  await expect(switchWalletNetwork(provider, 31337, false)).rejects.toEqual({ code: 4902 });
  expect(calls).toEqual(["wallet_switchEthereumChain"]);
  await expect(switchWalletNetwork({ request: async () => { throw { code: 4001 }; }, on() {}, removeListener() {} } as EIP1193Provider, 1301, true)).rejects.toEqual({ code: 4001 });
});

test("deep links only select supported roles", () => {
  expect(workspaceRole("solver")).toBe("solver");
  expect(workspaceRole("constructor")).toBe("lp");
  expect(workspaceRole(["curator"])).toBe("lp");
});
