import { expect, test } from "bun:test";
import type { EIP1193Provider } from "viem";
import { discoverWallets, switchWalletNetwork, type WalletChoice } from "../lib/wallets";
import { workspaceRole } from "../lib/workspace-roles";

test("wallet discovery deduplicates announcements and never requests accounts", () => {
  const target = new EventTarget();
  const provider = { request: () => { throw Error("unexpected RPC"); }, on() {}, removeListener() {} };
  const announce = (id: string) => target.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
    detail: { info: { uuid: id, name: "Test wallet" }, provider },
  }));
  target.addEventListener("eip6963:requestProvider", () => { announce("one"); announce("two"); });
  let choices: WalletChoice[] = [];
  const stop = discoverWallets(target as Window, list => { choices = list; });
  stop();
  expect(choices.map(w => w.id)).toEqual(["one"]);
});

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
  await expect(switchWalletNetwork(provider, 1301, false)).rejects.toThrow("loopback RPC");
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
