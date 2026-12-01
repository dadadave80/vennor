import { expect, test } from "bun:test";
import { type DecisionRecord, type Hash, hashIntent, type Intent, type IntentDomain } from "@vennor/sdk";
import { flowIntentTypedData, hashFlowIntent } from "@vennor/sdk";
import { type Hex, recoverAddress, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BoundedSigner, type OperatorGrant, type PreflightOutcome, type SignerChain } from "../src/signer";
import type { CustodyRequest, PrimaryType } from "../src/signer";
import { AgentStore } from "../src/store";
import { decide } from "../src/manager";
import { configHashFor } from "../src/manager";
import { hashRecord } from "../src/hash";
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

function flowFixture() {
  const f = signingFixture();
  const domain: IntentDomain = {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(f.snapshot.market.block.chainId),
    verifyingContract: f.snapshot.market.clearinghouse,
  };
  const live = {
    nonceUsed: false,
    flow: { open: false, id: zeroHash as Hash },
    openedAt: null as bigint | null,
  };
  const digests = () => ({
    Intent: hashIntent(f.decision.intent!, domain),
    FlowIntent: hashFlowIntent(f.decision.intent!, domain),
  });
  const signatures = { Intent: "0x1234", FlowIntent: "0xf10f" } as const;
  const requests: CustodyRequest[] = [];
  const opened: Hex[] = [];
  f.chain.read = async (_intent: Intent, type: PrimaryType = "Intent") => ({
    ...structuredClone(f.readback),
    ...structuredClone(live),
    onchainDigest: digests()[type],
  });
  f.chain.verifySignature = async (_curator, candidate, signature) =>
    (candidate === digests().Intent && signature === signatures.Intent) ||
    (candidate === digests().FlowIntent && signature === signatures.FlowIntent);
  f.chain.preflightFlow = async () => ({
    blockHash: f.snapshot.market.block.hash,
    priceWad: f.snapshot.market.priceWad,
  });
  f.chain.simulateOpenFlow = async (_intent, signature) => {
    opened.push(signature);
    return { ok: true, flowId: digests().FlowIntent };
  };
  f.authority.resolve = async (_decision: DecisionRecord, type: PrimaryType = "Intent") => ({
    config: f.config,
    grant: { ...f.grant, configHash: f.config.configHash, digest: digests()[type] },
  });
  Object.assign(f.custody, {
    sign: async (request: CustodyRequest) => {
      requests.push(structuredClone(request));
      return signatures[request.primaryType];
    },
  });
  return { ...f, domain, live, digests, requests, opened };
}

test("a FlowIntent decision is signed once, stored with its type, and is not also signed as a fresh Intent", async () => {
  const f = flowFixture();
  const rested = await f.signer.authorize(f.decision, f.snapshot, "FlowIntent");
  expect(rested).toMatchObject({ digest: f.digests().FlowIntent, signature: "0xf10f", primaryType: "FlowIntent" });
  expect(f.requests.map((r) => [r.primaryType, r.typedData.primaryType, r.digest])).toEqual([
    ["FlowIntent", "FlowIntent", f.digests().FlowIntent],
  ]);
  expect(f.opened).toEqual(["0xf10f"]);
  expect(f.store.getDecision(f.decision.decisionId)?.primaryType).toBe("FlowIntent");
  expect(await f.signer.authorize(f.decision, f.snapshot, "FlowIntent")).toEqual(rested);
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});

test("the resume Intent is released only while this decision's flow is open on chain", async () => {
  const f = flowFixture();
  await f.signer.authorize(f.decision, f.snapshot, "FlowIntent");
  f.live.nonceUsed = true;
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  f.live.flow = { open: true, id: hashRecord("another flow") };
  await expect(f.signer.authorize(f.decision, f.snapshot)).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  f.live.flow = { open: true, id: f.digests().FlowIntent };
  const resumed = await f.signer.authorize(f.decision, f.snapshot);
  expect(resumed).toMatchObject({ digest: f.digests().Intent, signature: "0x1234", primaryType: "Intent" });
  expect(f.requests.map((r) => [r.primaryType, r.typedData.primaryType])).toEqual([
    ["FlowIntent", "FlowIntent"],
    ["Intent", "Intent"],
  ]);
  expect(await f.signer.authorize(f.decision, f.snapshot)).toEqual(resumed);
  expect(f.requests).toHaveLength(2);
});

test("a plain Intent decision cannot be rested, and no FlowIntent is signed over an open flow or a failed open", async () => {
  const plain = flowFixture();
  await plain.signer.authorize(plain.decision, plain.snapshot);
  await expect(plain.signer.authorize(plain.decision, plain.snapshot, "FlowIntent")).rejects.toThrow();
  expect(plain.requests.map((r) => r.primaryType)).toEqual(["Intent"]);
  const busy = flowFixture();
  busy.live.flow = { open: true, id: hashRecord("another flow") };
  await expect(busy.signer.authorize(busy.decision, busy.snapshot, "FlowIntent")).rejects.toThrow();
  const closed = flowFixture();
  closed.chain.preflightFlow = async () => {
    throw Error("PoolNotOpen");
  };
  await expect(closed.signer.authorize(closed.decision, closed.snapshot, "FlowIntent")).rejects.toThrow();
  expect([...busy.requests, ...closed.requests]).toEqual([]);
  const refused = flowFixture();
  refused.chain.simulateOpenFlow = async () => ({ ok: false, reason: "pool-not-open" });
  await expect(refused.signer.authorize(refused.decision, refused.snapshot, "FlowIntent")).rejects.toThrow();
  expect(refused.store.getDecision(refused.decision.decisionId)?.status).toBe("uncertain");
});

test("on a hook-referenced pair a FlowIntent must become valid after the opening second", async () => {
  const f = flowFixture();
  f.snapshot.market.oracle = f.snapshot.market.hook;
  f.snapshot.openedAt = "1";
  Object.assign(f.config, { priceBandBps: "700", outsidePriceMaxAge: "30" });
  f.config.configHash = configHashFor(f.config);
  // The chain read carries no outside price; the signer takes the operator's from the supplied snapshot.
  const supplied = {
    ...f.snapshot,
    outside: { priceWad: f.snapshot.market.priceWad, observedAt: f.snapshot.market.block.timestamp },
  };
  const decision = decide(supplied, f.config, "7");
  expect(decision.action).toBe("propose-rebalance");
  Object.assign(f.decision, decision);
  f.projected.digest = f.digests().Intent;
  f.live.openedAt = BigInt(decision.intent!.validAfter);
  await expect(f.signer.authorize(f.decision, supplied, "FlowIntent")).rejects.toThrow("opening");
  expect(f.requests).toEqual([]);
  f.live.openedAt -= 1n;
  await expect(f.signer.authorize(f.decision, f.snapshot, "FlowIntent")).rejects.toThrow("decision mismatch");
  expect((await f.signer.authorize(f.decision, supplied, "FlowIntent")).primaryType).toBe("FlowIntent");
});

test("a FlowIntent signature does not verify as the curator's Intent signature", async () => {
  const curator = privateKeyToAccount(generatePrivateKey());
  const { decision, snapshot } = signingFixture();
  const domain: IntentDomain = {
    name: "VennorClearinghouse",
    version: "1",
    chainId: BigInt(snapshot.market.block.chainId),
    verifyingContract: snapshot.market.clearinghouse,
  };
  const signature = await curator.signTypedData(flowIntentTypedData(decision.intent!, domain));
  expect(await recoverAddress({ hash: hashFlowIntent(decision.intent!, domain), signature })).toBe(curator.address);
  expect(await recoverAddress({ hash: hashIntent(decision.intent!, domain), signature })).not.toBe(curator.address);
});
