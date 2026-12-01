import { expect, test } from "bun:test";
import { type Address, type Hex, keccak256, type PublicClient } from "viem";
import { validateDecisionRecord, validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/31337/seeded-pair.json";
import { reconcileNonce, type RouteConfiguration, routeOnce, type RouteProvider } from "../src/router";
import { admitRequest } from "../src/router";
import { flowIntentTypedData, type Hash, hashFlowIntent, intentTypedData } from "@vennor/sdk";
import { zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { managerFixture } from "./fixtures";
import { decide } from "../src/manager";
import { hashRecord } from "../src/hash";

function fixture() {
  const { snapshot, config } = managerFixture();
  const decision = decide(snapshot, config, "257");
  const solver = snapshot.curator;
  const signed = { decision, signature: "0x12" as Hex };
  const rules: RouteConfiguration["rules"] = {
    priority: "ready-at-then-request-id",
    maxMatchWaitMs: "10000",
    submissionMarginMs: "2000",
    modelDigest: hashRecord("unit cost model"),
    byConfig: {},
  };
  const configuration: RouteConfiguration = {
    rules,
    configHash: hashRecord(rules),
    decisionHashes: { [decision.requestId!]: hashRecord(decision) },
  };
  return { signed, solver, configuration };
}

const unusedProvider: RouteProvider = async () => {
  throw Error("unexpected RFQ");
};

test("a signed intent does not authorize altered queue metadata or a request missing from private storage", async () => {
  const { signed, solver, configuration } = fixture();
  const client = {} as PublicClient;
  const expected = { kind: "reject", reasonCode: "untrusted-decision-record" } as const;
  const spoof = structuredClone(signed);
  spoof.decision.readyAt = new Date(Date.parse(spoof.decision.readyAt!) + 1000).toISOString();
  expect(await routeOnce(client, manifest, [spoof], solver, configuration, unusedProvider)).toEqual(expected);
  expect(
    await routeOnce(
      client,
      manifest,
      [signed],
      solver,
      { ...configuration, decisionHashes: {} },
      unusedProvider,
    ),
  ).toEqual(expected);
});

test("deadline and caller cancellation independently interrupt a stalled read", async () => {
  const { signed, solver, configuration } = fixture();
  const client = { getChainId: () => new Promise(() => {}) } as unknown as PublicClient;
  expect(
    await routeOnce(client, manifest, [signed], solver, configuration, unusedProvider, { timeoutMs: 10 }),
  ).toEqual({ kind: "reject", reasonCode: "route-timeout" });
  const ac = new AbortController();
  const pending = routeOnce(client, manifest, [signed], solver, configuration, unusedProvider, {
    signal: ac.signal,
  });
  ac.abort();
  expect(await pending).toEqual({ kind: "reject", reasonCode: "route-aborted" });
});

function deployment() {
  const parsed = validateDeploymentManifest(manifest);
  if (!parsed.ok) throw Error("invalid manifest fixture");
  const m = parsed.value;
  return {
    ...m,
    domain: {
      name: "VennorClearinghouse",
      version: "1",
      verifyingContract: m.clearinghouse,
      chainId: BigInt(m.chainId),
    },
    blockNumber: 20n,
    verifiedBlockHash: m.blockHash,
  } satisfies VerifiedDeployment;
}

test("reconciliation reads the current common nonce bit at the canonical head, scoped to its vault and clearinghouse", async () => {
  const d = deployment(), headHash = hashRecord("new block");
  const intent = {
    ...fixture().signed.decision.intent!,
    vault: d.vaults[1].vault,
    policyHash: d.vaults[1].policyHash,
    poolId: d.poolId,
  };
  let used = false, chainId = d.chainId, reads = 0;
  const client = {
    getChainId: async () => chainId,
    getBlock: async (args: unknown) => {
      expect(args).toEqual({ blockTag: "latest" });
      return { number: 21n, hash: headHash, timestamp: 1800000001n };
    },
    readContract: async (args: Record<string, unknown>) => {
      expect(args).toMatchObject({
        functionName: "nonceUsed",
        args: [intent.vault, 257n],
        address: d.clearinghouse,
        blockHash: headHash,
        requireCanonical: true,
      });
      reads++;
      return used;
    },
  } as unknown as PublicClient;
  const available = await reconcileNonce(client, d, intent);
  expect(available).toEqual({
    status: "available",
    block: { chainId: String(d.chainId), number: "21", timestamp: "1800000001", hash: headHash },
  });
  used = true;
  expect((await reconcileNonce(client, d, intent)).status).toBe("consumed");
  await expect(reconcileNonce(client, d, { ...intent, vault: "0x0000000000000000000000000000000000000020" }))
    .rejects.toThrow("nonce-scope-mismatch");
  chainId++;
  await expect(reconcileNonce(client, d, intent)).rejects.toThrow("nonce-scope-mismatch");
  expect(reads).toBe(2);
});

test("a trusted request from an orphaned historical block is rejected before RFQ collection", async () => {
  const { signed, solver, configuration } = fixture(), d = deployment(), m = structuredClone(manifest);
  for (const key of Object.keys(m.runtimeCodeHashes)) {
    (m.runtimeCodeHashes as Record<string, string>)[key] = keccak256("0x6000");
  }
  const decision = signed.decision;
  Object.assign(decision.intent!, {
    vault: d.vaults[0].vault,
    poolId: d.poolId,
    policyHash: d.vaults[0].policyHash,
  });
  Object.assign(decision.market!, {
    clearinghouse: d.clearinghouse,
    poolId: d.poolId,
    hook: d.hook,
    oracle: d.oracle,
    staticFee: d.fee,
    tickSpacing: d.tickSpacing,
    currency0: { address: d.currencies[0], decimals: d.decimals[0] },
    currency1: { address: d.currencies[1], decimals: d.decimals[1] },
  });
  expect(validateDecisionRecord(decision)).toMatchObject({ ok: true });
  configuration.decisionHashes[decision.requestId!] = hashRecord(decision);
  const byAddress = (key: string) => d.currencies.findIndex((c) => c.toLowerCase() === key.toLowerCase());
  let providerCalls = 0, historicalReads = 0;
  const client = {
    getChainId: async () => d.chainId,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => {
      if (blockNumber === BigInt(decision.cutoff.number)) {
        historicalReads++;
        return {
          number: blockNumber,
          hash: hashRecord("replacement"),
          timestamp: BigInt(decision.cutoff.timestamp),
        };
      }
      return { number: 20n, hash: d.blockHash, timestamp: 1800000001n };
    },
    getBytecode: async () => "0x6000",
    readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
      const v = d.vaults.find((v) => v.vault.toLowerCase() === address.toLowerCase());
      const values: Record<string, unknown> = {
        manager: d.manager,
        poolManager: d.manager,
        oracle: d.oracle,
        currency0: d.currencies[0],
        currency1: d.currencies[1],
        token0: d.currencies[0],
        token1: d.currencies[1],
        buildId: d.buildId,
        factory: d.factory,
        bootstrapper: d.factory,
        initializer: d.factory,
        vaultA: d.vaults[0].vault,
        vaultB: d.vaults[1].vault,
        isSealed: true,
        registeredVault: true,
        curator: v?.curator,
        clearinghouse: d.clearinghouse,
        poolId: d.poolId,
        policyHash: v?.policyHash,
        mandate: v?.policy,
        poolKey: {
          currency0: d.currencies[0],
          currency1: d.currencies[1],
          fee: d.fee,
          tickSpacing: d.tickSpacing,
          hooks: d.hook,
        },
        decimals: d.decimals[byAddress(address)],
        eip712Domain: [
          "0x0f",
          "VennorClearinghouse",
          "1",
          BigInt(d.chainId),
          d.clearinghouse,
          m.eip712Domain[5],
          [],
        ],
      };
      for (const [k, val] of Object.entries(d.helpers)) values[k[0].toLowerCase() + k.slice(1)] = val;
      if (!(functionName in values)) throw Error(functionName);
      return values[functionName];
    },
  } as unknown as PublicClient;
  const result = await routeOnce(client, m, [signed], solver, configuration, async () => {
    providerCalls++;
    return { quotes: [], routes: [] };
  });
  expect(result).toEqual({ kind: "reject", reasonCode: "orphaned-decision-cutoff" });
  expect(historicalReads).toBe(1);
  expect(providerCalls).toBe(0);
});

test("a spent nonce is resumable only while its own flow rests, and only with the curator's Intent signature", async () => {
  const d = deployment(), curator = privateKeyToAccount(generatePrivateKey());
  d.vaults[0] = { ...d.vaults[0], curator: curator.address };
  const intent = {
    ...fixture().signed.decision.intent!,
    vault: d.vaults[0].vault,
    policyHash: d.vaults[0].policyHash,
    poolId: d.poolId,
  };
  const block = { chainId: String(d.chainId), number: "20", hash: d.verifiedBlockHash, timestamp: "1800000001" };
  const flowId = hashFlowIntent(intent, d.domain);
  const resume = await curator.signTypedData(intentTypedData(intent, d.domain));
  const rest = await curator.signTypedData(flowIntentTypedData(intent, d.domain));
  let used = true, flow: readonly [boolean, Hash] = [true, flowId];
  const client = {
    getChainId: async () => d.chainId,
    getBlock: async () => ({ number: 20n, hash: d.verifiedBlockHash, timestamp: 1800000001n }),
    readContract: async (args: { functionName: string; blockHash: Hash; requireCanonical: boolean }) => {
      expect(args).toMatchObject({ blockHash: d.verifiedBlockHash, requireCanonical: true });
      if (args.functionName === "nonceUsed") return used;
      if (args.functionName === "flow") return [flow[0], true, 0n, 0n, 0n, flow[1]];
      throw Error(args.functionName);
    },
    call: async () => ({ data: "0x" }),
  } as unknown as PublicClient;
  expect(await admitRequest(client, d, intent, resume, block)).toEqual({
    nonceUsed: true,
    flowOpen: true,
    flowForeign: false,
  });
  expect(await admitRequest(client, d, intent, rest, block)).toEqual({ reject: "invalid-request-signature" });
  flow = [true, hashRecord("another flow") as Hash];
  expect(await admitRequest(client, d, intent, resume, block)).toEqual({
    nonceUsed: true,
    flowOpen: false,
    flowForeign: true,
  });
  flow = [false, zeroHash];
  expect(await admitRequest(client, d, intent, rest, block)).toEqual({
    nonceUsed: true,
    flowOpen: false,
    flowForeign: false,
  });
  used = false;
  expect(await admitRequest(client, d, intent, rest, block)).toEqual({ reject: "invalid-request-signature" });
  expect(await admitRequest(client, d, intent, resume, block)).toEqual({
    nonceUsed: false,
    flowOpen: false,
    flowForeign: false,
  });
});

test("a FlowIntent envelope is opened through openFlow, never routed to settlement", async () => {
  const { signed, solver, configuration } = fixture();
  expect(
    await routeOnce(
      {} as PublicClient,
      manifest,
      [{ ...signed, primaryType: "FlowIntent" }],
      solver,
      configuration,
      unusedProvider,
    ),
  ).toEqual({ kind: "reject", reasonCode: "flow-intent-not-settleable" });
});
