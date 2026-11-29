import { describe, expect, test } from "bun:test";
import {
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeErrorResult,
  keccak256,
  type PublicClient,
} from "viem";
import { pairClearinghouseAbi } from "../src/abi";
import { type SettlementCall, simulateSettlement } from "../src/simulation";
import manifest from "../../deployments/31337/seeded-pair.json";
import { validateDeploymentManifest, verifyDeployment } from "../src/deployment";

import { hasVennorPermissions, hookMask } from "../src/hookPermissions";

test("accepts the v4 hook permission address and rejects each one-bit mismatch", () => {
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
