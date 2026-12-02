import { expect, test } from "bun:test";
import type { PublicClient } from "viem";
import { validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/1301/flow-workspace.json";
import record from "../../deployments/1301/flow-pair.json";
import { readRpcUrl, readVerifiedPair } from "../lib/pair-observer";

const parsed = validateDeploymentManifest(manifest);
if (!parsed.ok) throw Error("Invalid fixture");
const deployment: VerifiedDeployment = {
  ...parsed.value,
  blockNumber: BigInt(record.snapshot.blockNumber),
  verifiedBlockHash: parsed.value.blockHash,
  domain: {
    name: "VennorClearinghouse",
    version: "1",
    chainId: 1301n,
    verifyingContract: parsed.value.clearinghouse,
  },
};
function provider(canonical: boolean) {
  return {
    async getBlock(args: { blockNumber?: bigint; blockHash?: string }) {
      return {
        hash: args.blockNumber && !canonical ? "0x1234" : deployment.blockHash,
        number: deployment.blockNumber,
        timestamp: BigInt(deployment.vaults[0].policy.depositClose),
      };
    },
    async readContract(
      args: { address: string; functionName: string; blockHash?: string; requireCanonical?: boolean },
    ) {
      expect(args.blockHash).toBe(deployment.blockHash);
      expect(args.requireCanonical).toBe(true);
      const values: Record<string, unknown> = {
        mark: [0, 0, 0, false],
        symbol: args.address === deployment.currencies[0] ? "VDB" : "VDA",
        phase: 0,
        totalAssets: [100n * 10n ** 18n, 100n * 10n ** 18n],
        totalSupply: 10n ** 18n,
        openConsentUntil: 0,
        openable: false,
        managementPaused: false,
        flow: [false],
      };
      if (!(args.functionName in values)) throw Error("Unexpected call");
      return values[args.functionName];
    },
  } as unknown as PublicClient;
}
test("the default manifest ties the workspace and canonical manager to public deployment evidence", () => {
  expect(manifest.blockHash).toBe(record.snapshot.blockHash);
  expect(manifest.chainId).toBe(1301);
  for (const c of record.contracts) {
    expect(String(deployment.runtimeCodeHashes[c.address])).toBe(c.runtimeHash);
  }
  expect(deployment.vaults.map((v) => String(v.vault))).toEqual(record.snapshot.vaults.map((v) => v.address));
  expect(readRpcUrl(1301, "")).toBe("https://sepolia.unichain.org");
  expect(readRpcUrl(31337, "")).toBe("http://127.0.0.1:8545");
  expect(() => readRpcUrl(1, "")).toThrow();
});
test("both balances, chain, symbols and cutoff use the same canonical observation", async () => {
  const snap = await readVerifiedPair(provider(true), deployment, manifest.environment, false);
  expect(snap.symbols).toEqual(["VDB", "VDA"]);
  for (const vault of snap.vaults) {
    expect(vault.phase).toBe("Setup");
    expect(vault.assets).toEqual(["100", "100"]);
    expect(vault.depositsOpen).toBe(false);
    expect(vault.consentLive).toBe(false);
  }
  expect(snap.tradingOpen).toBe(false);
  expect(snap.publicNetwork).toBe(false);
  expect(JSON.parse(JSON.stringify(snap)).blockHash).toBe(record.snapshot.blockHash);
});
test("the observer refuses a head reorganized during the read", async () => {
  await expect(readVerifiedPair(provider(false), deployment, manifest.environment, false)).rejects.toThrow(
    "Snapshot changed",
  );
});
