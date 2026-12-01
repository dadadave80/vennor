// Run only inside scripts/rehearse_deployment.py's disposable fixture chain.
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  type Hash,
  http,
  parseAbi,
} from "viem";
import { foundry } from "viem/chains";
import { strategyVaultAbi, verifyDeployment } from "@vennor/sdk";
import { VaultReader } from "../src/chain";
import { configHashFor, decide } from "../src/manager";
import { AgentStore } from "../src/store";
import { BoundedSigner, type PrimaryType } from "../src/signer";
import { hashRecord } from "../src/hash";
import {
  approvalTypedData,
  CuratorApprovalAuthority,
  eoaCustody,
  type StrategyApproval,
} from "../src/custody";

export const mockOperators = [
  { name: "Arrakish Treasury", targetBaseBps: "4500", maxSellToken1: "2000000000" },
  { name: "KeyPebble Capital", targetBaseBps: "5500", maxSellToken1: "1600000000" },
] as const;

export async function localContext(url: string, file: string, paired = false) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error("local Anvil required");
  const client = createPublicClient({ cacheTime: 0, chain: foundry, transport: http(url) });
  const wallet = createWalletClient({ chain: foundry, transport: http(url) });
  if (
    await client.getChainId() !== 31337 ||
    !(await client.request({ method: "web3_clientVersion" })).toLowerCase().includes("anvil")
  ) throw Error("local Anvil required");
  const manifest = await Bun.file(file).json();
  const selected = await verifyDeployment(client, manifest);
  if (!selected.ok) throw Error(JSON.stringify(selected.errors));
  const d = selected.value;
  const accounts = await wallet.getAddresses();
  const [fund] = accounts;
  const solver = accounts[5];
  const vault = d.vaults[0];
  const testClient = createTestClient({ chain: foundry, mode: "anvil", transport: http(url) });
  const tokenAbi = parseAbi([
    "function mint(address,uint256)",
    "function approve(address,uint256) returns(bool)",
  ]);
  async function mined(tx: Promise<Hash>) {
    const receipt = await client.waitForTransactionReceipt({ hash: await tx });
    if (receipt.status !== "success") {
      throw Error("local transaction reverted at block " + receipt.blockNumber);
    }
    return receipt;
  }
  const inventory: [Address, bigint][] = [[d.currencies[1], 10000n * 10n ** 6n]];
  if (paired) inventory.push([d.currencies[0], 5n * 10n ** 18n]);
  for (const [currency, funding] of inventory) {
    await mined(
      wallet.writeContract({
        gas: 8_000_000n,
        account: fund,
        address: currency,
        abi: tokenAbi,
        functionName: "mint",
        args: [solver, funding],
      }),
    );
    await mined(
      wallet.writeContract({
        gas: 8_000_000n,
        account: solver,
        address: currency,
        abi: tokenAbi,
        functionName: "approve",
        args: [d.clearinghouse, funding],
      }),
    );
  }
  await testClient.setNextBlockTimestamp({ timestamp: BigInt(vault.policy.depositClose) + 1n });
  await testClient.mine({ blocks: 1 });
  for (const v of (paired ? d.vaults : [vault])) {
    const { timestamp } = await client.getBlock();
    await mined(
      wallet.writeContract({
        gas: 8_000_000n,
        account: v.curator,
        address: v.vault,
        abi: strategyVaultAbi,
        functionName: "approveOpen",
        args: [Number(timestamp) + 3600],
      }),
    );
    await mined(
      wallet.writeContract({
        gas: 8_000_000n,
        account: fund,
        address: v.vault,
        abi: strategyVaultAbi,
        functionName: "activate",
        args: [1n],
      }),
    );
  }
  await testClient.setNextBlockTimestamp({ timestamp: (await client.getBlock()).timestamp + 65n });
  await testClient.mine({ blocks: 1 });

  const chain = new VaultReader(client, manifest, {
    input: "operator-authorized-agent",
    execution: "local-canonical",
  });
  const store = new AgentStore(":memory:");
  async function authorizeInventory(
    index: 0 | 1,
    validForSeconds = "600",
    primaryType: PrimaryType = "Intent",
    priceBandBps = "0",
    outsidePriceWad?: string,
  ) {
    const vault = d.vaults[index];
    const curator = accounts[1 + index];
    if (curator.toLowerCase() !== vault.curator.toLowerCase()) throw Error("wrong demo curator");
    const read = await chain.snapshot(vault.vault);
    // On a hook-referenced pair the band centres on an outside price, stamped at the snapshot's chain time.
    const s = outsidePriceWad
      ? { ...read, outside: { priceWad: outsidePriceWad, observedAt: read.market.block.timestamp } }
      : read;
    const approvalId = hashRecord({
      demo: "local curator approval",
      curator: vault.curator,
      vault: vault.vault,
    });
    const control = { id: approvalId, curator: vault.curator, vault: vault.vault, chainId: d.chainId };
    const fields = {
      strategyId: "inventory-target",
      pluginVersion: "1",
      vault: vault.vault,
      policyHash: vault.policyHash,
      maxMatchWaitMs: "10000",
      validForSeconds,
      maxActionCostQuote: "10000000",
      maxExplicitFeeQuote: "10000",
      minLiquidity: "1",
      maxSlippageBps: "20",
      priceBandBps,
      targetBaseBps: mockOperators[index].targetBaseBps,
      toleranceBps: "100",
      maxSellToken0: "1000000000000000000",
      maxSellToken1: mockOperators[index].maxSellToken1,
      ...(outsidePriceWad ? { outsidePriceMaxAge: "30" } : {}),
      authority: {
        pathOrUri: "local-operator://approvals/" + approvalId,
        sha256: hashRecord(control).slice(2),
      },
    } as const;
    const config = { ...fields, configHash: configHashFor(fields) };
    const approval: StrategyApproval = {
      id: approvalId,
      curator: vault.curator,
      vault: vault.vault,
      configHash: config.configHash,
      notBefore: s.market.block.timestamp,
      expiresAt: vault.policy.expiry,
      action: "authorize-rebalance",
    };
    const signature = await wallet.signTypedData({
      ...approvalTypedData(d.domain, approval),
      account: curator,
    });
    let revoked = false;
    const authority = new CuratorApprovalAuthority(
      client,
      d.domain,
      async (key) => key === config.configHash ? { approval, config, signature, revoked } : null,
    );

    const scope = { chainId: String(d.chainId), clearinghouse: d.clearinghouse, vault: vault.vault };
    const decision = store.plan(scope, config.configHash, (n) => decide(s, config, n));
    if (!decision.intent) throw Error("demo held: " + decision.reasons.join(", "));
    const signer = new BoundedSigner({
      store,
      chain,
      authority,
      custody: eoaCustody(wallet, curator),
      nowSeconds: async () => (await client.getBlock()).timestamp,
    });
    const signed = await signer.authorize(decision, s, primaryType);
    return {
      decision,
      signature: signed.signature,
      signed,
      s,
      config,
      authority,
      signer,
      revoke: () => {
        revoked = true;
      },
    };
  }
  return {
    client,
    wallet,
    accounts,
    solver,
    manifest,
    d,
    testClient,
    store,
    authorizeInventory,
    mined,
    chain,
  };
}
