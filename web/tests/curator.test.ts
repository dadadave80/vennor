import { expect, test } from "bun:test";
import { type Address, type PublicClient, type WalletClient } from "viem";
import { hashIntent, validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/31337/seeded-pair.json";
import {
  checkInstruction,
  draftIntent,
  type Instruction,
  managementIssue,
  type ManagementState,
  quoteSettlement,
  SessionDesk,
  signInstruction,
} from "../lib/curator";

function fixture() {
  const m = validateDeploymentManifest(manifest);
  if (!m.ok) throw Error("fixture");
  const d: VerifiedDeployment = {
    ...m.value,
    blockNumber: 20n,
    verifiedBlockHash: m.value.blockHash,
    domain: {
      name: "VennorClearinghouse",
      version: "1",
      chainId: 31337n,
      verifyingContract: m.value.clearinghouse,
    },
  };
  const solver = "0x0000000000000000000000000000000000000044" as Address;
  const snapshots = d.vaults.map((v) => {
    const time = BigInt(v.policy.depositClose) + 120n;
    return {
      v,
      phase: 1,
      paused: false,
      epoch: 1n,
      budget: 1000000000n,
      time,
      position: { lower: v.policy.initialLower, upper: v.policy.initialUpper, liquidity: 10n },
      assets: [20n * 10n ** 18n, 40000n * 10n ** 6n],
      reference: [2000000000n, -200312, time],
      last: time - 100n,
    } satisfies ManagementState;
  });
  const rows = snapshots.map((s, i) => {
    const intent = draftIntent(d, s, BigInt(i + 1));
    if (i === 1) {
      intent.sellAmount = String(BigInt(intent.sellAmount) / 2n);
      intent.minBuyAmount = String(BigInt(intent.minBuyAmount) / 2n);
    }
    return {
      intent,
      signature: "0x00",
      digest: hashIntent(intent, d.domain),
      solver,
      preference: "match",
    } satisfies Instruction;
  });
  return { d, solver, snapshots, rows };
}

test("private session desk separates solver identities, preserves match deadline on resubmit and binds every signed field", () => {
  const { d, rows, solver } = fixture(), desk = new SessionDesk();
  desk.submit(d, rows[0], 1000);
  desk.submit(d, rows[0], 5000);
  expect(desk.inbox(d, solver)).toHaveLength(1);
  expect(desk.inbox(d, solver)[0].matchUntilMs).toBe(11000);
  expect(desk.inbox(d, d.vaults[0].curator)).toHaveLength(0);
  const tamper = structuredClone(rows[0]);
  tamper.intent.maxActionCostQuote = "0";
  expect(() => desk.submit(d, tamper)).toThrow("does not match");
  desk.remove(rows[0].digest);
  expect(desk.inbox(d, solver)).toHaveLength(0);
});

test("paired residual quantities and each signed gross minimum remain independent of input order", () => {
  const { d, rows, solver } = fixture();
  const quote = quoteSettlement(d, [rows[1], rows[0]], solver, 2000000000n);
  expect(quote.call.mode).toBe("paired");
  const [a, b] = quote.legs;
  expect(a.row.digest).toBe(rows[0].digest);
  expect(a.matchedSell).toBe(b.matchedBuy);
  expect(a.matchedBuy).toBe(b.matchedSell);
  expect(quote.needed).toEqual([0n, a.residualBuy]);
  for (const leg of quote.legs) {
    expect(leg.buyAmountGross).toBeGreaterThanOrEqual(BigInt(leg.row.intent.minBuyAmount));
    expect(leg.buyAmountGross).toBeGreaterThanOrEqual(
      quoteSettlement(d, [leg.row], solver, quote.price).legs[0].buyAmountGross,
    );
    expect(leg.explicitFeeQuote).toBe(0n);
  }
  const capped = structuredClone(rows[0]);
  capped.intent.maxActionCostQuote = "0";
  capped.digest = hashIntent(capped.intent, d.domain);
  expect(() => quoteSettlement(d, [capped], solver, quote.price)).toThrow(
    "This update exceeds Vault A’s limit.",
  );
  const worse = structuredClone(rows[1]);
  worse.intent.minBuyAmount = String(10n ** 34n);
  worse.digest = hashIntent(worse.intent, d.domain);
  expect(() => quoteSettlement(d, [rows[0], worse], solver, quote.price)).toThrow("output limit");
  expect(() => quoteSettlement(d, [{ ...rows[0], preference: "independent" }, rows[1]], solver, quote.price))
    .toThrow("opposite-direction");
});

test("expired, paused, changed-epoch and closed instructions cannot be reviewed while a surviving vault can execute independently", () => {
  const { d, rows, snapshots, solver } = fixture();
  const [s] = snapshots, i = rows[0].intent;
  expect(() => checkInstruction(i, s, d)).not.toThrow();
  expect(() => checkInstruction({ ...i, deadline: String(s.time - 1n) }, s, d)).toThrow("execution window");
  expect(() => checkInstruction(i, { ...s, epoch: 2n }, d)).toThrow("epoch changed");
  expect(() => checkInstruction(i, { ...s, paused: true }, d)).toThrow("paused");
  expect(() => checkInstruction(i, { ...s, assets: [0n, 0n] }, d)).toThrow(
    "sell quantity exceeds current vault inventory",
  );
  expect(() => checkInstruction(i, { ...s, budget: 0n }, d)).toThrow("remaining cost budget");
  expect(managementIssue({ ...snapshots[1], phase: 2 })).toContain("closed");
  expect(quoteSettlement(d, [rows[0]], solver, 2000000000n).call.mode).toBe("single");
});

test("signing from the wrong account is blocked; declining typed data leaves no request or inventory approvals", async () => {
  const { d, rows, snapshots, solver } = fixture(), i = rows[0].intent, s = snapshots[0];
  const c = {
    getChainId: async () => 31337,
    getBlock: async () => ({ number: 20n, hash: d.blockHash, timestamp: s.time }),
    readContract: async ({ functionName }: { functionName: string }) => ({
      hashIntent: rows[0].digest,
      phase: s.phase,
      managementPaused: s.paused,
      positionEpoch: s.epoch,
      remainingBudgetQuote: s.budget,
      position: s.position,
      totalAssets: s.assets,
      lastRebalanceAt: s.last,
      read: s.reference,
      nonceUsed: false,
    }[functionName]),
  } as unknown as PublicClient;
  let signs = 0, approvals = 0;
  const w = {
    getChainId: async () => 31337,
    getAddresses: async () => [s.v.curator],
    signTypedData: async () => {
      signs++;
      throw Object.assign(Error("User rejected"), { code: 4001 });
    },
    writeContract: async () => {
      approvals++;
    },
  } as unknown as WalletClient;
  await expect(signInstruction(c, w, solver, d, i, solver, "match")).rejects.toThrow("curator");
  await expect(signInstruction(c, w, s.v.curator, d, i, solver, "match")).rejects.toThrow("User rejected");
  const contractWallet = { ...w, signTypedData: async () => "0xaabb" } as unknown as WalletClient;
  let word = "0x1626ba7e" + "00".repeat(28);
  const contractClient = {
    ...c,
    call: async (args: { account: Address; to: Address; blockHash: string; requireCanonical: boolean }) => {
      expect(args).toMatchObject({
        account: d.clearinghouse,
        to: s.v.curator,
        blockHash: d.verifiedBlockHash,
        requireCanonical: true,
      });
      return { data: word };
    },
  } as unknown as PublicClient;
  expect(
    (await signInstruction(contractClient, contractWallet, s.v.curator, d, i, solver, "match")).signature,
  ).toBe("0xaabb");
  word = "0x1626ba7e";
  await expect(signInstruction(contractClient, contractWallet, s.v.curator, d, i, solver, "match")).rejects
    .toThrow("did not verify");
  expect(signs).toBe(1);
  expect(approvals).toBe(0);
});
