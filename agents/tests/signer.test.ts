import { expect, test } from "bun:test";
import { type DecisionRecord, type Hash, hashIntent, type Intent, type IntentDomain } from "@vennor/sdk";
import { BoundedSigner, type OperatorGrant, type PreflightOutcome, type SignerChain } from "../src/signer";
import { AgentStore } from "../src/store";
import { decide } from "../src/manager";
import { managerFixture } from "./fixtures";

function signingFixture() {
  const { snapshot, config } = managerFixture("recenter");
  const decision = decide(snapshot, config, "7");
  if (!decision.intent) throw new Error("fixture must propose a rebalance");
  const intent = decision.intent;
  const domain: IntentDomain = {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(snapshot.market.block.chainId),
    verifyingContract: snapshot.market.clearinghouse,
  };
  const digest = hashIntent(intent, domain);
  const time = BigInt(snapshot.market.block.timestamp);
  const grant: OperatorGrant = {
    id: "operator-approval",
    action: "authorize-rebalance",
    chainId: snapshot.market.block.chainId,
    clearinghouse: domain.verifyingContract,
    vault: snapshot.vault,
    curator: snapshot.curator,
    digest,
    configHash: config.configHash,
    notBefore: (time - 1n).toString(),
    expiresAt: intent.deadline,
    revoked: false,
  };
  const quote = BigInt(snapshot.assets.token1) - BigInt(intent.maxExplicitFeeQuote);
  const projected: PreflightOutcome = {
    blockHash: snapshot.market.block.hash,
    digest,
    sold: "0",
    boughtGross: "0",
    feeQuote: intent.maxExplicitFeeQuote,
    chargedCostQuote: intent.maxExplicitFeeQuote,
    liquidity: snapshot.position.liquidity,
    assetsAfter: { token0: snapshot.assets.token0, token1: String(quote) },
    idleAfter: { token0: "0", token1: "0" },
  };
  const readback = {
    snapshot,
    onchainDigest: digest,
    nonceUsed: false,
    spotTick: snapshot.market.referenceTick,
  };
  const chain: SignerChain = {
    read: async () => structuredClone(readback),
    preflight: async () => structuredClone(projected),
    verifySignature: async (_curator, candidate, signature) => candidate === digest && signature === "0x1234",
  };
  const store = new AgentStore(":memory:");
  let calls = 0;
  const authority = { resolve: async (_decision: DecisionRecord) => ({ config, grant }) };
  const custody = {
    sign: async () => {
      calls++;
      return "0x1234" as const;
    },
  };
  const signer = new BoundedSigner({ chain, store, custody, authority, nowSeconds: () => time });
  return {
    signer,
    snapshot,
    config,
    decision,
    chain,
    readback,
    grant,
    digest,
    projected,
    authority,
    custody,
    calls: () => calls,
    store,
  };
}

test("one custody approval is verified, persisted and reused only with a current grant", async () => {
  const f = signingFixture();
  const first = await f.signer.authorize(f.decision, f.snapshot);
  expect(first.digest).toBe(f.digest);
  expect(await f.signer.authorize(f.decision, f.snapshot)).toEqual(first);
  f.grant.revoked = true;
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.calls()).toBe(1);
});

test("rejected grants, nonces, altered decisions and failed economic bounds never reach custody", async () => {
  const changes: ((f: ReturnType<typeof signingFixture>) => void)[] = [
    (f) => {
      f.decision.reasons.push("untrusted suggestion");
    },
    (f) => {
      f.snapshot.market.domainName = "MandateClearinghouse";
    },
    (f) => {
      f.decision.intent!.policyHash = ("0x" + "00".repeat(32)) as Hash;
    },
    (f) => {
      f.decision.intent!.positionEpoch = "9";
    },
    (f) => {
      Object.assign(f.config, { pluginVersion: "unapproved" });
    },
    (f) => {
      Object.assign(f.decision.intent!, { recipient: f.snapshot.curator });
    },
    (f) => {
      f.snapshot.market.oracleUpdatedAt = "1";
    },
    (f) => {
      f.snapshot.managementPaused = true;
    },
    (f) => {
      f.decision.intent!.deadline = "1";
    },
    (f) => {
      f.decision.evidence.input = "synthetic";
    },
    (f) => {
      f.grant.notBefore = (BigInt(f.snapshot.market.block.timestamp) + 1n).toString();
    },
    (f) => {
      f.grant.digest = ("0x" + "ab".repeat(32)) as Hash;
    },
    (f) => {
      f.grant.curator = f.snapshot.vault;
    },
    (f) => {
      f.grant.expiresAt = "1";
    },
    (f) => {
      f.grant.action = "transfer" as OperatorGrant["action"];
    },
    (f) => {
      f.readback.nonceUsed = true;
    },
    (f) => {
      f.readback.spotTick += 2_000;
    },
    (f) => {
      f.readback.onchainDigest = ("0x" + "cd".repeat(32)) as Hash;
    },
    (f) => {
      f.projected.chargedCostQuote = f.snapshot.remainingBudgetQuote;
    },
    (f) => {
      f.projected.assetsAfter.token1 = "0";
    },
    (f) => {
      f.projected.blockHash = ("0x" + "ef".repeat(32)) as Hash;
    },
    (f) => {
      f.projected.liquidity = "0";
    },
    (f) => {
      f.projected.idleAfter = { ...f.projected.assetsAfter };
    },
  ];
  for (const mutate of changes) {
    const f = signingFixture();
    mutate(f);
    await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
    expect(f.calls()).toBe(0);
  }
});

test("drift immediately before custody invalidates the prepared outcome", async () => {
  const f = signingFixture();
  let reads = 0;
  f.chain.read = async (_intent: Intent) => ({ ...f.readback, nonceUsed: ++reads > 1 });
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.calls()).toBe(0);
});

test("uncertain or unverifiable custody output cannot be retried automatically", async () => {
  const f = signingFixture();
  f.chain.verifySignature = async () => false;
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.calls()).toBe(1);
});

test("grant revocation during signature verification prevents release", async () => {
  const f = signingFixture();
  f.chain.verifySignature = async () => {
    f.grant.revoked = true;
    return true;
  };
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.calls()).toBe(1);
});
