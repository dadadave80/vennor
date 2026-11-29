import { expect, test } from "bun:test";
import seed from "../../deployments/31337/seeded-pair.json";
import { verifySeedReceipts } from "../scripts/verify-lifecycle";

test("replays historical seed receipts, including factory payments and receiver balances", () => {
  expect(verifySeedReceipts(seed).chainId).toBe(31337);
});

test("rejects rewritten seed amount or missing creation receipt", () => {
  const changed = structuredClone(seed);
  changed.vaults[0].amount1 = "1";
  expect(() => verifySeedReceipts(changed)).toThrow();
  const truncated = structuredClone(seed);
  truncated.receipts.shift();
  truncated.receiptCount--;
  expect(() => verifySeedReceipts(truncated)).toThrow();
});

test("rejects mixed transaction logs and reversed token units", () => {
  const changed = structuredClone(seed);
  changed.receipts.at(-1)!.logs[0].transactionHash = changed.receipts[0].transactionHash;
  expect(() => verifySeedReceipts(changed)).toThrow();
  const units = structuredClone(seed);
  units.decimals.reverse();
  expect(() => verifySeedReceipts(units)).toThrow();
});

test("replays all seven mined stages and rejects forged authority, budgets, exits and missing peer", async () => {
  const { createHash } = await import("node:crypto");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { verifyLifecycle } = await import("../scripts/verify-lifecycle");
  const directory = process.env.VENNOR_LIFECYCLE_EVIDENCE_DIR ??
    fileURLToPath(new URL("../../deployments/31337/template-deploy/", import.meta.url));
  const bytes = await Bun.file(join(directory, "seeded-pair.json")).bytes();
  const capturedSeed = JSON.parse(new TextDecoder().decode(bytes));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const captured = await Bun.file(join(directory, "lifecycle.json")).json() as Parameters<
    typeof verifyLifecycle
  >[1];
  const replay = (life: typeof captured) => verifyLifecycle(capturedSeed, life, digest);
  expect(replay(captured).uniqueAuthorizations).toBe(3);
  const edits = [
    (r: typeof captured) => r.stages.pop(),
    (r: typeof captured) => {
      r.stages[3].authority![0].recoveredCurator = r.stages[3].post.solver;
    },
    (r: typeof captured) => {
      r.stages[4].post.vaults[0].remainingBudgetQuote = "1";
    },
    (r: typeof captured) => {
      r.stages[5].post.vaults[0].holderBalances[1] = "0";
    },
    (r: typeof captured) => {
      r.stages[6].post.vaults[1].supply = "1";
    },
  ];
  for (const tamper of edits) {
    const copy = structuredClone(captured);
    tamper(copy);
    expect(() => replay(copy)).toThrow();
  }
});
