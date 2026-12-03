import { expect, test } from "bun:test";
import { type Address, type PublicClient, type WalletClient } from "viem";
import { hashIntent, validateDeploymentManifest, type VerifiedDeployment } from "@vennor/sdk";
import manifest from "../../deployments/31337/seeded-pair.json";
import {
  checkInstruction,
  draftIntent,
  parseReferencePrice,
  formatReferencePrice,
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
  expect(() => checkInstruction(i, { ...s, epoch: 2n }, d)).toThrow("the vault changed after it was signed");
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

import { consentWindowEnd, curatorFlowError, flowGate, flowSold, flowValidAfterFloor, ForeignFlowError } from "../lib/curator";

test("a foreign open flow is reported as flow active and blocks settlement; a matching one passes its sold amount", () => {
  expect(() => flowGate({ status: "foreign", sold: 0n }, false)).toThrow(ForeignFlowError);
  expect(() => flowGate({ status: "foreign", sold: 0n }, true)).toThrow("settlement is not offered until it closes");
  expect(String(curatorFlowError(new ForeignFlowError("Blocked.")))).toContain("Recover original terms");
  const other = Error("other");
  expect(curatorFlowError(other)).toBe(other);
  expect(flowGate({ status: "open", sold: 3n }, true)).toBe(3n);
  expect(flowGate({ status: "open", sold: 0n }, true)).toBe(0n);
  expect(() => flowGate({ status: "open", sold: null }, true)).toThrow("Resume management");
  // A full public fill passes its amount; the curator can still settle it, and the solver desk calls it filled.
  expect(flowGate({ status: "open", sold: 2n }, true)).toBe(2n);
  expect(() => flowGate({ status: "spent", sold: null }, true)).toThrow("filled or cancelled");
  expect(() => flowGate(null, true)).toThrow("filled or cancelled");
  expect(flowGate({ status: "unopened", sold: 0n }, false)).toBeNull();
  expect(flowGate(null, false)).toBeNull();
});

test("a resumed flow settles only the unfilled part; the plan keeps the whole-leg quote and the solver funds the scaled residual", () => {
  const { d, rows, solver } = fixture(), price = 2000000000n, row = rows[0];
  const sellAmount = BigInt(row.intent.sellAmount), flowSold = sellAmount * 3n / 10n;
  const plain = quoteSettlement(d, [row], solver, price);
  const resumed = quoteSettlement(d, [row], solver, price, new Map([[row.digest, flowSold]]));
  const [leg] = resumed.legs;
  expect(leg.flowSold).toBe(flowSold);
  expect(leg.matchedSell).toBe(0n);
  expect(leg.residualSell).toBe(sellAmount - flowSold);
  if (resumed.call.mode !== "single" || plain.call.mode !== "single") throw Error("mode");
  expect(resumed.call.plan.residualBuy).toBe(plain.call.plan.residualBuy);
  const scaled = (plain.legs[0].residualBuy * (sellAmount - flowSold) + sellAmount - 1n) / sellAmount;
  expect(leg.residualBuy).toBe(scaled);
  expect(resumed.needed).toEqual([0n, scaled]);
  expect(leg.buyAmountGross).toBe(scaled);
  expect(plain.legs[0].flowSold).toBe(0n);
  expect(plain.legs[0].residualSell).toBe(sellAmount);
});

test("a resting flow settles singly, never in a pair", () => {
  const { d, rows, solver } = fixture();
  expect(() => quoteSettlement(d, rows, solver, 2000000000n, new Map([[rows[0].digest, 1n]]))).toThrow(
    "settles singly",
  );
});

test("a resumed instruction is checked against the inventory it still has to sell", () => {
  const { d, rows, snapshots } = fixture(), [s] = snapshots, i = rows[0].intent;
  const sellAmount = BigInt(i.sellAmount), flowSold = sellAmount / 2n;
  const held = { ...s, assets: [sellAmount - flowSold, s.assets[1]] as const };
  expect(() => checkInstruction(i, held, d)).toThrow("sell quantity exceeds");
  expect(() => checkInstruction(i, held, d, flowSold)).not.toThrow();
});

test("opening consent lasts at most an hour from the pinned block and never past the mandate expiry", () => {
  expect(consentWindowEnd(1800000000n, 1900000000n)).toBe(1800003600n);
  expect(consentWindowEnd(1800000000n, 1800000600n)).toBe(1800000600n);
  expect(() => consentWindowEnd(1800000601n, 1800000600n)).toThrow("expired");
});

test("the FlowIntent validAfter floor is the second after the opening on a hook-referenced pair only", async () => {
  const { d } = fixture();
  let reads = 0, opened = 0;
  const c = { readContract: async () => (reads++, opened) } as unknown as PublicClient;
  expect(await flowValidAfterFloor(c, d, d.blockHash)).toBeNull();
  expect(reads).toBe(0);
  const hook = { ...d, referenceSource: "hook" as const };
  expect(await flowValidAfterFloor(c, hook, d.blockHash)).toBeNull();
  opened = 1_700_000_000;
  expect(await flowValidAfterFloor(c, hook, d.blockHash)).toBe(1_700_000_001n);
});

import { hashFlowIntent, pairClearinghouseAbi, toRuntimeIntent } from "@vennor/sdk";
import { encodeFunctionData } from "viem";
import { recoverOrder, reviewInstruction, reviewOrder } from "../lib/curator";

test("the curator review resumes its own open flow on a spent nonce and shows flow active for a foreign one", async () => {
  const { d, rows, snapshots } = fixture(), s = snapshots[0], row = rows[0], i = row.intent;
  const flowDigest = hashFlowIntent(i, d.domain), sellAmount = BigInt(i.sellAmount);
  const unsold = sellAmount - sellAmount * 3n / 10n, sellId = BigInt(d.currencies[0]);
  const client = (flowId: string, used: boolean) => ({
    getChainId: async () => 31337,
    getBlock: async () => ({ number: 20n, hash: d.blockHash, timestamp: s.time }),
    readContract: async (r: { functionName: string; args?: readonly unknown[] }) => {
      const open = flowId !== "none";
      const replies: Record<string, unknown> = {
        hashIntent: row.digest,
        hashFlowIntent: flowDigest,
        phase: s.phase,
        managementPaused: s.paused,
        positionEpoch: s.epoch,
        remainingBudgetQuote: s.budget,
        position: s.position,
        totalAssets: s.assets,
        lastRebalanceAt: s.last,
        read: s.reference,
        nonceUsed: used,
        mark: [0, 1, 1, true],
        vaults: r.args?.[0] === 0n ? d.vaults[0].vault : d.vaults[1].vault,
        orders: [open, true, 2n, 1n],
        flow: [open, true, 2n, open ? sellAmount : 0n, 1n, open ? flowId : "0x" + "00".repeat(32)],
        sessionFlow: ["0x" + "00".repeat(32), 0n, 0n],
        balanceOf: r.args?.[1] === sellId ? unsold : 0n,
        allowance: r.args?.[2] === sellId ? unsold : 0n,
      };
      if (!(r.functionName in replies)) throw Error(r.functionName);
      return replies[r.functionName];
    },
  }) as unknown as PublicClient;
  const posted = await reviewOrder(client("none", false), d, i);
  expect(posted.preview.typedData.primaryType).toBe("FlowIntent");
  expect(posted.preview.digest).toBe(flowDigest);
  await expect(reviewOrder(client(flowDigest, true), d, i)).rejects.toThrow("already has an order");
  const openInput = encodeFunctionData({abi:pairClearinghouseAbi,functionName:"openFlow",args:[toRuntimeIntent(i),"0x00"]});
  const stored = client(flowDigest,true);
  const recoveredClient = Object.assign(stored, {
    getTransaction: async () => ({to:d.clearinghouse,blockHash:d.blockHash,input:openInput}),
    getTransactionReceipt: async () => ({status:"success",blockHash:d.blockHash,blockNumber:20n}),
  }) as unknown as PublicClient;
  expect(await recoverOrder(recoveredClient,d,i.vault,d.blockHash)).toEqual(i);
  await expect(recoverOrder(recoveredClient,d,d.vaults[1].vault,d.blockHash)).rejects.toThrow("different or closed");
  const own = await reviewInstruction(client(flowDigest, true), d, i);
  expect(own.flowSold).toBe(sellAmount * 3n / 10n);
  const foreign = client("0x" + "ab".repeat(32), false);
  await expect(reviewInstruction(foreign, d, i, true)).rejects.toThrow(ForeignFlowError);
  expect((await reviewInstruction(foreign, d, i)).flowSold).toBeNull();
  await expect(reviewInstruction(client("none", true), d, i, true)).rejects.toThrow("filled or cancelled");
  expect((await reviewInstruction(client("none", false), d, i, true)).flowSold).toBeNull();
});

test("a fully filled flow settles with a zero residual and the whole-leg plan", () => {
  const { d, rows, solver } = fixture(), row = rows[0], sellAmount = BigInt(row.intent.sellAmount);
  const plain = quoteSettlement(d, [row], solver, 2000000000n);
  const full = quoteSettlement(d, [row], solver, 2000000000n, new Map([[row.digest, sellAmount]]));
  if (full.call.mode !== "single" || plain.call.mode !== "single") throw Error("mode");
  expect(full.legs[0]).toMatchObject({ residualSell: 0n, residualBuy: 0n, buyAmountGross: 0n, resumed: true });
  expect(full.needed).toEqual([0n, 0n]);
  expect(full.call.plan.residualBuy).toBe(plain.call.plan.residualBuy);
  expect(plain.legs[0].resumed).toBe(false);
});

test("human reference inputs encode the exact signed price in either token decimal order", () => {
  expect(parseReferencePrice("0.99", 18, 18)).toBe(990000000000000000n);
  expect(parseReferencePrice("1.01", 18, 18)).toBe(1010000000000000000n);
  expect(parseReferencePrice("001990.001000", 18, 6)).toBe(1990001000n);
  expect(parseReferencePrice(".5", 6, 18)).toBe(5n * 10n ** 29n);
  expect(parseReferencePrice("200", 20, 0)).toBe(2n);
  expect(() => parseReferencePrice("201", 20, 0)).toThrow("exactly");
  expect(() => parseReferencePrice("1.0000001", 18, 6)).toThrow("exactly");
  for (const invalid of ["", ".", "0.0", "1e-3", "-1", "1,000", "1.2.3"]) {
    expect(() => parseReferencePrice(invalid, 18, 18)).toThrow();
  }
});
test("the displayed reference is lossless even at uint256 and token decimal boundaries", () => {
  const max = (1n << 256n) - 1n;
  for (const [d0, d1] of [[18, 6], [6, 18], [18, 18], [0, 255], [255, 0]]) {
    for (const n of [1n, 100000000000000001n, max]) {
      expect(parseReferencePrice(formatReferencePrice(n, d0, d1), d0, d1)).toBe(n);
    }
  }
  expect(() => parseReferencePrice(formatReferencePrice(max + 1n, 18, 6), 18, 6)).toThrow();
});

import { checkSolverAddress, openRequests, resolveEnsName, timeLeft } from "../lib/curator";

test("solver address field explains each invalid case and checksums the valid one", () => {
  const me = "0x00000000000000000000000000000000000000aa" as Address;
  const valid = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  expect(checkSolverAddress("  ", me).issue).toContain("Enter");
  expect(checkSolverAddress("vitalik.eth", me)).toEqual({ ens: true });
  expect(checkSolverAddress("5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", me).issue).toContain("starts with 0x");
  expect(checkSolverAddress(valid.slice(0, 41), me).issue).toContain("this one has 41");
  expect(checkSolverAddress(valid + "0", me).issue).toContain("42 characters");
  expect(checkSolverAddress("0x" + "g".repeat(40), me).issue).toContain("0-9 and a-f");
  expect(checkSolverAddress(valid.replace("aA", "Aa"), me).issue).toContain("checksum");
  expect(checkSolverAddress("0x" + "0".repeat(40), me).issue).toContain("zero address");
  expect(checkSolverAddress(" " + valid.toLowerCase() + " ", me)).toEqual({ address: valid });
  const own = checkSolverAddress(me.toUpperCase().replace("0X", "0x"), me);
  expect(own.address).toBe("0x00000000000000000000000000000000000000AA");
  expect(own.issue).toBeUndefined();
  expect(own.note).toContain("your connected wallet");
});

test("ENS lookups map invalid names and unreachable resolvers to plain sentences", async () => {
  await expect(resolveEnsName("bad..eth", "http://127.0.0.1:9")).rejects.toThrow("valid ENS name");
  await expect(resolveEnsName("vennor-test.eth", "http://127.0.0.1:9")).rejects.toThrow("couldn't be reached");
});

test("the public request listing keeps only well-formed rows and checksums addresses", () => {
  const vault = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
  const row = { id: "ab".repeat(24), vault, sellToken0: true, sellAmount: "5000000", expires: 1_800_000_000, bids: 2 };
  expect(openRequests({ available: true })).toEqual([]);
  expect(openRequests(null)).toEqual([]);
  const [parsed] = openRequests({ requests: [row, { ...row, id: "nope" }, { ...row, sellAmount: "-1" }, { ...row, bids: "2" }] });
  expect(openRequests({ requests: [row, { ...row, id: "nope" }] })).toHaveLength(1);
  expect(parsed).toEqual({ ...row, vault: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", sellAmount: 5000000n });
  const [awarded] = openRequests({ requests: [{ ...row, awardedTo: vault }] });
  expect(awarded.awardedTo).toBe("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  expect(openRequests({ requests: [{ ...row, awardedTo: "0x12" }] })).toEqual([]);
  expect(openRequests({ requests: [{ ...row, deadline: "1800003600" }] })[0].deadline).toBe(1800003600n);
  expect(openRequests({ requests: [{ ...row, deadline: "-1" }] })[0].deadline).toBeUndefined();
});

import { curatorText, solverFlowError, solverText, VaultLimitError } from "../lib/curator";

test("every curator refusal a solver can hit reads in the solver's words", () => {
  const solver = (e: unknown, o?: Parameters<typeof solverFlowError>[1]) => (solverFlowError(e, o) as Error).message;
  for (const text of Object.values(curatorText)) {
    const shown = solver(Error(text));
    expect(shown).not.toBe(text);
    expect(shown).not.toMatch(/instruction|Review a new|Resume management|refreshed/i);
  }
  expect(solver(Error(curatorText.used))).toBe("Nothing is left of this request to fill.");
  expect(solver(Error(curatorText.window))).toBe(solverText.expired);
  expect(solver(Error(curatorText.window), { won: true })).toBe(solverText.awardExpired);
  expect(solver(Error(solverText.expired), { won: true })).toBe(solverText.awardExpired);
  expect(solver(Error(curatorText.window), { early: true })).toContain("not live yet");
  expect(solver(Error(curatorText.budget))).toContain("management cost budget is used up");
  expect(solver(new VaultLimitError("This update exceeds Vault A’s limit. Neither vault was changed. x"))).toContain("no longer fits");
  expect(solver(new ForeignFlowError("Another order rests on this vault, so settlement is not offered until it closes."))).not.toContain("Recover");
  for (const issue of ["The curator paused management.", "The vault is closed.", "The mandate expired.", "Management opens after activation.",
    "The reference price is stale or unavailable.", "Connect the account authorized for this step."]) {
    expect(solver(Error(issue))).not.toBe(issue);
  }
  expect(solver(Error("The vault waits 60 s between rebalances. Available in 12 s, at 10:00:00 UTC; this panel refreshes then."))).toContain("between rebalances");
  expect(solver(Error("Something else."))).toBe("Something else.");
});

test("time to expiry reads in minutes and hours", () => {
  expect(timeLeft(100, 100)).toBe("Expired");
  expect(timeLeft(130, 100)).toBe("Under a minute left");
  expect(timeLeft(100 + 9 * 60 + 59, 100)).toBe("9 min left");
  expect(timeLeft(100 + 3900, 100)).toBe("1 h 5 min left");
});

import { awardClaimMessage } from "../lib/curator";
import { awardClaimMessage as relayClaimMessage } from "../lib/solver-board-http";

test("the browser signs exactly the award-claim message the relay verifies", () => {
  const id = "ab".repeat(24);
  expect(awardClaimMessage(id)).toBe(relayClaimMessage(id));
});

test("flowSold reads the pause escrow whenever the allowance is zero with sell claims left", async () => {
  const { toHex } = await import("viem");
  const base = {
    vault: "0x00000000000000000000000000000000000000a1" as const, blockHash: ("0x" + "11".repeat(32)) as `0x${string}`,
    flow: { open: true, sellToken0: true, deadline: 9n, sellStart: 10n, priceWad: 1n, id: ("0x" + "22".repeat(32)) as `0x${string}` },
    claims: [6n, 0n] as [bigint, bigint], hookAllowance: [0n, 0n] as [bigint, bigint],
  };
  const held = (v: bigint) => ({ getStorageAt: async () => toHex(v, { size: 32 }) });
  // Paused and resumed: readFlowState reads it as sold out, the escrow says 6 are unsold.
  expect(await flowSold(held(6n), { ...base, sold: 10n })).toBe(4n);
  // A full fill that left one atom of dust.
  expect(await flowSold(held(0n), { ...base, claims: [1n, 0n], sold: 10n })).toBe(10n);
  expect(await flowSold(held(6n), { ...base, hookAllowance: [6n, 0n], sold: 4n })).toBe(4n);
});
