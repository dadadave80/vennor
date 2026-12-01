import { describe, expect, test } from "bun:test";
import {
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeErrorResult,
  getAddress,
  keccak256,
  type PublicClient,
  toHex,
} from "viem";
import { pairClearinghouseAbi } from "../src/abi";
import { type SettlementCall, simulateSettlement } from "../src/simulation";
import manifest from "../../deployments/31337/seeded-pair.json";
import { validateDeploymentManifest, verifyDeployment } from "../src/deployment";

import { hasVennorPermissions, hookMask, legacyHookMask } from "../src/hookPermissions";

test("accepts the v4 hook permission address and rejects each one-bit mismatch", () => {
  expect(hookMask).toBe("0x2ac8");
  expect(hookMask).toBe(manifest.hookMask);
  expect(hasVennorPermissions(manifest.hook)).toBe(true);
  for (let bit = 0n; bit < 14n; bit++) {
    expect(hasVennorPermissions((BigInt(manifest.hook) ^ (1n << bit)).toString())).toBe(false);
  }
});

function fixture() {
  const m = structuredClone(manifest);
  for (const key of Object.keys(m.runtimeCodeHashes)) {
    (m.runtimeCodeHashes as Record<string, string>)[key] = keccak256("0x6000");
  }
  const helpers = Object.entries(m.helpers);
  const client = {
    getChainId: async () => m.chainId,
    getBlock: async () => ({ number: 21n, hash: m.blockHash }),
    getBytecode: async () => "0x6000",
    readContract: async ({ address, functionName, args, blockNumber }: {
      address: string;
      functionName: string;
      args?: unknown[];
      blockNumber: bigint;
    }) => {
      expect(blockNumber).toBe(21n);
      const a = address.toLowerCase();
      const v = m.vaults.find((v) => v.vault.toLowerCase() === a);
      if (functionName === "decimals") {
        return m.decimals[m.currencies.findIndex((c) => c.toLowerCase() === a)];
      }
      if (functionName === "mandate") return v?.policy;
      if (functionName === "poolKey") {
        return {
          currency0: m.currencies[0],
          currency1: m.currencies[1],
          fee: m.fee,
          tickSpacing: m.tickSpacing,
          hooks: m.hook,
        };
      }
      if (functionName === "eip712Domain") {
        return [
          "0x0f",
          "VennorClearinghouse",
          "1",
          BigInt(m.chainId),
          m.clearinghouse,
          m.eip712Domain[5],
          [],
        ];
      }
      if (functionName === "registeredVault") {
        return m.vaults.some((v) => v.vault.toLowerCase() === String(args?.[0]).toLowerCase());
      }
      const helper = helpers.find(([name]) => name.toLowerCase() === functionName.toLowerCase());
      if (helper) return helper[1];
      const known: Record<string, unknown> = {
        manager: m.manager,
        poolManager: m.manager,
        currency0: m.currencies[0],
        currency1: m.currencies[1],
        token0: m.currencies[0],
        token1: m.currencies[1],
        oracle: m.oracle,
        buildId: m.buildId,
        factory: m.factory,
        bootstrapper: m.factory,
        initializer: m.factory,
        vaultA: m.vaults[0].vault,
        vaultB: m.vaults[1].vault,
        isSealed: true,
        curator: v?.curator,
        clearinghouse: m.clearinghouse,
        poolId: m.poolId,
        policyHash: v?.policyHash,
      };
      if (!(functionName in known)) throw Error(functionName);
      return known[functionName];
    },
  };
  return { m, client: client as unknown as PublicClient };
}

describe("deployment identity", () => {
  test("reads the checked-in rehearsal manifest", () => {
    expect(validateDeploymentManifest(manifest).ok).toBe(true);
  });
  test("rejects wrong domain, unordered assets, and missing runtime hash", () => {
    for (
      const change of [
        (m: typeof manifest) => {
          m.eip712Domain[1] = "MandateClearinghouse";
        },
        (m: typeof manifest) => {
          m.currencies.reverse();
        },
        (m: typeof manifest) => {
          delete (m.runtimeCodeHashes as Record<string, string>)[m.factory];
        },
      ]
    ) {
      const m = structuredClone(manifest);
      change(m);
      expect(validateDeploymentManifest(m).ok).toBe(false);
    }
  });
  test("verifies state at one block and rejects drift", async () => {
    const { m, client } = fixture();
    const result = await verifyDeployment(client, m);
    expect(result.ok).toBe(true);
    m.decimals[0] = 17;
    const immutable = fixture().client;
    expect((await verifyDeployment(immutable, m)).ok).toBe(false);
    m.decimals[0] = 18;
    m.vaults[0].policy.maxWidth += 1;
    expect((await verifyDeployment(immutable, m)).ok).toBe(false);
    (m.runtimeCodeHashes as Record<string, string>)[m.hook] = "0x" + "11".repeat(32);
    expect((await verifyDeployment(immutable, m)).ok).toBe(false);
    expect((await verifyDeployment(immutable, { ...m, chainId: 1 })).ok).toBe(false);
  });
});

test("simulation binds the solver, verified block and mode-specific calldata; rejects failure and reorg", async () => {
  const { m, client } = fixture();
  const result = await verifyDeployment(client, m);
  if (!result.ok) throw Error("fixture failed verification");
  const verified = result.value;
  const leg = (index: number) => ({
    signature: "0x1234" as const,
    intent: {
      vault: verified.vaults[index]!.vault,
      policyHash: verified.vaults[index]!.policyHash,
      poolId: verified.poolId,
      positionEpoch: "1",
      nonce: "9",
      validAfter: "2",
      deadline: "3",
      lower: -120,
      upper: 120,
      sellToken0: true,
      sellAmount: "0",
      minBuyAmount: "0",
      minLiquidity: "1",
      maxActionCostQuote: "0",
      maxExplicitFeeQuote: "0",
      minPriceWad: "1",
      maxPriceWad: "2000000000",
    },
  });
  const solver = verified.vaults[0].curator;
  const calls: SettlementCall[] = [
    { mode: "single", leg: leg(1), plan: { residualBuy: 0n, feeQuote: 0n } },
    {
      mode: "paired",
      a: leg(0),
      b: leg(1),
      plan: { enableCross: true, residualBuyA: 0n, residualBuyB: 0n, feeAQuote: 0n, feeBQuote: 0n },
    },
  ];
  for (const call of calls) {
    const simulate = async (
      request: { account: string; address: string; blockNumber: bigint; functionName: string },
    ) => {
      expect(request.account).toBe(solver);
      expect(request.address).toBe(verified.clearinghouse);
      expect(request.blockNumber).toBe(verified.blockNumber);
      expect(request.functionName).toBe(call.mode === "single" ? "executeSingle" : "execute");
      return { result: verified.poolId };
    };
    const ok = await simulateSettlement(
      { ...client, simulateContract: simulate } as unknown as PublicClient,
      verified,
      call,
      solver,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(decodeFunctionData({ abi: pairClearinghouseAbi, data: ok.value.data }).functionName).toBe(
        call.mode === "single" ? "executeSingle" : "execute",
      );
    }
  }
  const wrongSolver = await simulateSettlement(
    client,
    verified,
    calls[0]!,
    "0x0000000000000000000000000000000000000000",
  );
  expect(wrongSolver).toEqual({ ok: false, errors: [{ code: "invalid-address", path: "solver" }] });
  const wrong = {
    ...calls[0],
    mode: "single" as const,
    leg: { ...leg(0), intent: { ...leg(0).intent, vault: solver } },
    plan: { residualBuy: 0n, feeQuote: 0n },
  };
  expect((await simulateSettlement(client, verified, wrong, solver)).ok).toBe(false);
  const reorg = { ...client, getBlock: async () => ({ hash: verified.poolId }) } as unknown as PublicClient;
  expect((await simulateSettlement(reorg, verified, calls[0]!, solver)).ok).toBe(false);
  const rejected = {
    ...client,
    simulateContract: async () => {
      throw new ContractFunctionRevertedError({
        abi: pairClearinghouseAbi,
        functionName: "executeSingle",
        data: encodeErrorResult({ abi: pairClearinghouseAbi, errorName: "NonceAlreadyUsed" }),
      });
    },
  } as unknown as PublicClient;
  const failed = await simulateSettlement(rejected, verified, calls[0]!, solver);
  expect(failed).toEqual({
    ok: false,
    errors: [{ code: "simulation-reverted", path: "call", detail: "NonceAlreadyUsed" }],
  });
});

describe("pair reference and hook mask", () => {
  test("a deployment manifest accepts only the current hook mask, never the legacy one", async () => {
    const { m, client } = fixture();
    const legacy = {
      ...m,
      hookMask: "0x" + legacyHookMask.toString(16),
      hook: getAddress(toHex(((BigInt(m.hook) >> 14n) << 14n) | legacyHookMask, { size: 20 })),
    };
    expect(hasVennorPermissions(legacy.hook, legacyHookMask)).toBe(true);
    const rejected = { ok: false as const, errors: [{ code: "invalid-deployment-manifest", path: "hookMask" }] };
    expect(validateDeploymentManifest(legacy)).toEqual(rejected);
    expect(await verifyDeployment(client, legacy)).toEqual(rejected);
  });

  test("a pair whose oracle is its hook keeps a distinct factory oracle; anything else is rejected", () => {
    const external = validateDeploymentManifest(manifest);
    if (!external.ok) throw Error(JSON.stringify(external.errors));
    expect(external.value.referenceSource).toBe("external");
    expect(external.value.factoryOracle).toBe(external.value.oracle);
    const hooked = validateDeploymentManifest({ ...manifest, oracle: manifest.hook, factoryOracle: manifest.oracle });
    if (!hooked.ok) throw Error(JSON.stringify(hooked.errors));
    expect(hooked.value.referenceSource).toBe("hook");
    expect(hooked.value.oracle).toBe(hooked.value.hook);
    expect(hooked.value.factoryOracle).toBe(external.value.oracle);
    for (
      const [change, path] of [
        [{ oracle: manifest.hook, factoryOracle: manifest.hook }, "addresses"],
        [{ oracle: manifest.factory }, "oracle"],
        [{ factoryOracle: manifest.currencies[0] }, "oracle"],
        [{ factoryOracle: undefined }, "factoryOracle"],
      ] as const
    ) {
      expect(validateDeploymentManifest({ ...manifest, ...change })).toEqual({
        ok: false,
        errors: [{ code: "invalid-deployment-manifest", path }],
      });
    }
  });

  test("verification checks the factory's constructor oracle and the vaults' hook", async () => {
    const { m, client } = fixture();
    const hooked = { ...m, oracle: m.hook, factoryOracle: m.oracle };
    const read = client.readContract as unknown as (q: { address: string; functionName: string }) => Promise<unknown>;
    const vaultOracle = (answer: string) =>
      ({
        ...client,
        readContract: async (q: { address: string; functionName: string }) =>
          q.functionName === "oracle" && q.address.toLowerCase() !== m.factory.toLowerCase() ? answer : read(q),
      }) as unknown as PublicClient;
    const verified = await verifyDeployment(vaultOracle(m.hook), hooked);
    if (!verified.ok) throw Error(JSON.stringify(verified.errors));
    expect(verified.value.referenceSource).toBe("hook");
    expect(verified.value.oracle).toBe(verified.value.hook);
    const wrong = await verifyDeployment(vaultOracle(m.oracle), hooked);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.errors[0]!.code).toBe("deployment-mismatch");
      expect(m.vaults.map((v) => getAddress(v.vault) + ".oracle")).toContain(wrong.errors[0]!.path);
    }
  });
});

import { strategyVaultAbi, vennorHookAbi } from "../src/abi";
import { hashFlowIntent, type Intent } from "../src/intent";

test("simulation opens a flow, binds its id, and maps the flow, opening and resume errors to stable reasons", async () => {
  const { m, client } = fixture();
  const result = await verifyDeployment(client, m);
  if (!result.ok) throw Error("fixture failed verification");
  const verified = result.value, solver = verified.vaults[0].curator;
  const intent: Intent = {
    vault: verified.vaults[1].vault,
    policyHash: verified.vaults[1].policyHash,
    poolId: verified.poolId,
    positionEpoch: "1",
    nonce: "9",
    validAfter: "2",
    deadline: "3",
    lower: -120,
    upper: 120,
    sellToken0: true,
    sellAmount: "5",
    minBuyAmount: "0",
    minLiquidity: "1",
    maxActionCostQuote: "0",
    maxExplicitFeeQuote: "0",
    minPriceWad: "1",
    maxPriceWad: "2000000000",
  };
  const flowId = hashFlowIntent(intent, verified.domain);
  const open: SettlementCall = { mode: "flow-open", leg: { intent, signature: "0x1234" } };
  const opening = (result: unknown) =>
    ({
      ...client,
      simulateContract: async (request: { account: string; address: string; blockNumber: bigint; functionName: string }) => {
        expect([request.account, request.address, request.blockNumber, request.functionName])
          .toEqual([solver, verified.clearinghouse, verified.blockNumber, "openFlow"]);
        return { result };
      },
    }) as unknown as PublicClient;
  const opened = await simulateSettlement(opening(flowId), verified, open, solver);
  expect(opened.ok && opened.value.batchId).toBe(flowId);
  expect(opened.ok && opened.value.flowId).toBe(flowId);
  expect(opened.ok && decodeFunctionData({ abi: pairClearinghouseAbi, data: opened.value.data }).functionName)
    .toBe("openFlow");
  expect(await simulateSettlement(opening(verified.poolId), verified, open, solver)).toEqual({
    ok: false,
    errors: [{ code: "invalid-simulation-result", path: "flowId" }],
  });
  expect((await simulateSettlement(opening(flowId), verified, {
    mode: "flow-open",
    leg: { intent: { ...intent, vault: solver }, signature: "0x1234" },
  }, solver)).ok).toBe(false);

  const revert = (abi: typeof pairClearinghouseAbi | typeof vennorHookAbi, errorName: string, flow?: unknown) =>
    ({
      ...client,
      readContract: async (request: { functionName: string; address: string; blockNumber: bigint }) => {
        if (request.functionName !== "flow") return client.readContract(request as never);
        expect([request.address, request.blockNumber]).toEqual([intent.vault, verified.blockNumber]);
        if (!flow) throw Error("no flow read expected");
        return flow;
      },
      simulateContract: async () => {
        throw new ContractFunctionRevertedError({
          abi,
          functionName: "openFlow",
          data: encodeErrorResult({ abi, errorName } as never),
        });
      },
    }) as unknown as PublicClient;
  for (
    const [abi, errorName, reason] of [
      [pairClearinghouseAbi, "FlowActive", "flow-active"],
      [vennorHookAbi, "PoolNotOpen", "pool-not-open"],
      [vennorHookAbi, "LiquidityExhausted", "liquidity-exhausted"],
      [vennorHookAbi, "InvalidOrder", "invalid-order"],
      [strategyVaultAbi, "OpenNotApproved", "open-not-approved"],
      [pairClearinghouseAbi, "InvalidFill", "invalid-fill"],
    ] as const
  ) {
    expect(await simulateSettlement(revert(abi as never, errorName), verified, open, solver)).toEqual({
      ok: false,
      errors: [{ code: "simulation-reverted", path: "call", detail: errorName, reason }],
    });
  }

  const resume: SettlementCall = {
    mode: "single",
    leg: { intent, signature: "0x1234" },
    plan: { residualBuy: 0n, feeQuote: 0n },
  };
  const openFlow = [true, true, 3n, 5n, 1n, flowId];
  expect(await simulateSettlement(revert(pairClearinghouseAbi, "InvalidSignature", openFlow), verified, resume, solver))
    .toEqual({
      ok: false,
      errors: [{
        code: "simulation-reverted",
        path: "call",
        detail: "InvalidSignature",
        reason: "resume-needs-intent-signature",
      }],
    });
  for (const flow of [[false, false, 0n, 0n, 0n, "0x" + "00".repeat(32)], [true, true, 3n, 5n, 1n, verified.poolId]]) {
    expect(await simulateSettlement(revert(pairClearinghouseAbi, "InvalidSignature", flow), verified, resume, solver))
      .toEqual({ ok: false, errors: [{ code: "simulation-reverted", path: "call", detail: "InvalidSignature" }] });
  }
});
