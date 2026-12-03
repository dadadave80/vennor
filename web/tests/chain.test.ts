import { expect, test } from "bun:test";
import {
  addChainParams,
  addressUrl,
  blockUrl,
  explorer,
  forkChain,
  gasFunding,
  publicChain,
  sourceUrl,
  swapContracts,
  txUrl,
} from "../lib/chain";
import { getAbiItem } from "viem";
import { strategyVaultAbi } from "@vennor/sdk";
import { formatPolicyValue, policyLabels, tokenLabel } from "../lib/labels";

const address = "0x00B036B58a818B1BC34d502D3fE730Db729e62AC";

test("explorer helpers point at Blockscout and Sourcify", () => {
  expect(addressUrl(address)).toBe(`https://unichain-sepolia.blockscout.com/address/${address}`);
  expect(txUrl("0xabc")).toBe("https://unichain-sepolia.blockscout.com/tx/0xabc");
  expect(blockUrl(69403006n)).toBe("https://unichain-sepolia.blockscout.com/block/69403006");
  expect(sourceUrl(address)).toBe(`https://repo.sourcify.dev/1301/${address}`);
});

test("wallet network params use the public RPC and Blockscout", () => {
  expect(addChainParams).toEqual({
    chainId: "0x515",
    chainName: "Unichain Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://sepolia.unichain.org"],
    blockExplorerUrls: [explorer.base],
  });
  expect(publicChain.id).toBe(1301);
  expect(publicChain.blockExplorers.default.url).toBe(explorer.base);
  expect(forkChain(31337).name).toBe("Local fork (chain 31337)");
  expect(swapContracts.permit2).toBe("0x000000000022D473030F116dDEE9F6B43aC78BA3");
});

test("gas funding links are present and https", () => {
  expect(gasFunding.links.length).toBeGreaterThan(0);
  for (const link of gasFunding.links) expect(link.url.startsWith("https://")).toBe(true);
});

test("policy values never show placeholder token names", () => {
  expect(tokenLabel([], 0)).not.toMatch(/token ?[01]/i);
  expect(formatPolicyValue("sellAmount", 1_500_000n, [6, 18], ["VDA", "VDB"])).toBe("1.5 VDA");
  expect(formatPolicyValue("minBuyAmount", 1_000_000n, [6, 18], ["VDA", "VDB"], false)).toBe("1 VDA");
  expect(formatPolicyValue("maxExplicitFeeQuote", 10n ** 18n, [6, 18], ["VDA", "VDB"])).toBe("1 VDB");
  expect(formatPolicyValue("deadline", 0, [6, 18], [])).toBe("No limit");
  expect(formatPolicyValue("deadline", 1_700_000_000, [6, 18], [])).toBe("2023-11-14 22:13 UTC");
});

test("every vault mandate field has a label and a readable value", () => {
  const fields = getAbiItem({ abi: strategyVaultAbi, name: "mandate" }).outputs[0].components.map((c) => c.name);
  expect(fields.length).toBe(16);
  for (const name of fields) expect(Object.hasOwn(policyLabels, name)).toBe(true);
  const show = (key: keyof typeof policyLabels, value: string | number) => formatPolicyValue(key, value, [18, 18], ["VDA", "VDB"]);
  expect(show("depositClose", "1700000000")).toBe("2023-11-14 22:13 UTC");
  expect(show("expiry", "1700000060")).toBe("2023-11-14 22:14 UTC");
  expect(show("maxIdleBps", "5000")).toBe("50%");
  expect(show("maxActionCostBps", "100")).toBe("1%");
  expect(show("minRebalanceInterval", "60")).toBe("1 min");
  expect(show("oracleMaxAge", "3600")).toBe("1 h");
  expect(show("oracleMaxAge", "90")).toBe("90 s");
  expect(show("initialLower", -1200)).toBe("tick -1200");
  expect(show("maxWidth", 3600)).toBe("3600 ticks");
  expect(show("sessionBudgetQuote", "10000000000000000000")).toBe("10 VDB");
  expect(show("roundingToleranceQuote", "10")).toBe("0.00000000000000001 VDB");
});
