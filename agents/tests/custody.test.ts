import { expect, test } from "bun:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type PublicClient } from "viem";
import { type IntentDomain } from "@vennor/sdk";
import { hashFlowIntent, hashIntent } from "@vennor/sdk";
import { approvalTypedData, CuratorApprovalAuthority, type StrategyApproval } from "../src/custody";
import { verifyCuratorSignature } from "../src/chain";
import { managerFixture } from "./fixtures";
import { hashRecord } from "../src/hash";
import { decide } from "../src/manager";

test("standing approval is authenticated by the existing curator and scoped to the chain, config and action", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { snapshot, config } = managerFixture();
  snapshot.curator = owner.address;
  const decision = decide(snapshot, config, "2");
  const block = snapshot.market.block;
  const domain: IntentDomain = {
    name: "VennorClearinghouse",
    version: "1",
    verifyingContract: snapshot.market.clearinghouse,
    chainId: BigInt(block.chainId),
  };
  const rpc = {
    getBlock: async () => ({ ...block, number: BigInt(block.number), timestamp: BigInt(block.timestamp) }),
    getChainId: async () => Number(domain.chainId),
    call: async () => ({ data: "0x" }),
  } as unknown as PublicClient;
  const approval: StrategyApproval = {
    action: "authorize-rebalance",
    configHash: config.configHash,
    curator: owner.address,
    vault: snapshot.vault,
    id: hashRecord("local-grant"),
    notBefore: block.timestamp,
    expiresAt: snapshot.policy.expiry,
  };
  const record = {
    config,
    approval,
    signature: await owner.signTypedData(approvalTypedData(domain, approval)),
    revoked: false,
  };
  const authority = new CuratorApprovalAuthority(rpc, domain, async () => record);
  expect((await authority.resolve(decision))?.grant.curator).toBe(owner.address);
  record.revoked = true;
  expect(await authority.resolve(decision)).toBeNull();
  record.revoked = false;
  const signed = record.signature;
  record.signature = await privateKeyToAccount(generatePrivateKey()).signTypedData(
    approvalTypedData(domain, approval),
  );
  expect(await authority.resolve(decision)).toBeNull();
  record.signature = signed;
  record.approval.expiresAt = String(BigInt(record.approval.expiresAt) + 1n);
  expect(await authority.resolve(decision)).toBeNull();
});

test("ERC-1271 validation uses the clearinghouse caller, pinned block, and full ABI magic word", async () => {
  const { snapshot: s } = managerFixture();
  let result = "0x1626ba7e" + "00".repeat(28);
  const client = {
    getChainId: async () => Number(s.market.block.chainId),
    getBlock: async () => s.market.block,
    call: async ({ account, blockHash }: { account: string; blockHash: string }) => {
      expect(account).toBe(s.market.clearinghouse);
      expect(blockHash).toBe(s.market.block.hash);
      return { data: result };
    },
  } as unknown as PublicClient;
  const check = () =>
    verifyCuratorSignature(
      client,
      s.market.clearinghouse,
      s.curator,
      hashRecord("test digest"),
      "0xaabb",
      s.market.block,
    );
  expect(await check()).toBe(true);
  result = "0x1626ba7e";
  expect(await check()).toBe(false);
  result += "ff".repeat(28);
  expect(await check()).toBe(false);
});

test("a standing approval grants the digest of the primary type being signed", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { snapshot, config } = managerFixture();
  snapshot.curator = owner.address;
  const decision = decide(snapshot, config, "3");
  const block = snapshot.market.block;
  const domain: IntentDomain = {
    name: "VennorClearinghouse",
    version: "1",
    verifyingContract: snapshot.market.clearinghouse,
    chainId: BigInt(block.chainId),
  };
  const rpc = {
    getBlock: async () => ({ ...block, number: BigInt(block.number), timestamp: BigInt(block.timestamp) }),
    getChainId: async () => Number(domain.chainId),
    call: async () => ({ data: "0x" }),
  } as unknown as PublicClient;
  const approval: StrategyApproval = {
    action: "authorize-rebalance",
    configHash: config.configHash,
    curator: owner.address,
    vault: snapshot.vault,
    id: hashRecord("local-grant"),
    notBefore: block.timestamp,
    expiresAt: snapshot.policy.expiry,
  };
  const signature = await owner.signTypedData(approvalTypedData(domain, approval));
  const authority = new CuratorApprovalAuthority(rpc, domain, async () => ({ config, approval, signature, revoked: false }));
  expect((await authority.resolve(decision))?.grant.digest).toBe(hashIntent(decision.intent!, domain));
  expect((await authority.resolve(decision, "FlowIntent"))?.grant.digest).toBe(
    hashFlowIntent(decision.intent!, domain),
  );
});
