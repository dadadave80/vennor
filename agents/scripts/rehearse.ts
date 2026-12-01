import {
  pairClearinghouseAbi,
  readSettlementReceipt,
  simulateSettlement,
  toRuntimeIntent,
  verifyDeployment,
  vennorHookAbi,
} from "@vennor/sdk";
import { type Address, decodeEventLog, parseAbi } from "viem";
import { hashRecord } from "../src/hash";
import { localContext } from "./local-context";

const [url, file] = process.argv.slice(2);
const seeded = await Bun.file(file).json();
// A pair referenced by its hook opens only at a first swap with both vaults openable, so both curators consent.
const hooked = String(seeded.oracle).toLowerCase() === String(seeded.hook).toLowerCase();
const { client, wallet, testClient, accounts, manifest, solver, store, chain, d, mined, authorizeInventory } =
  await localContext(url, file, hooked);
const vault = d.vaults[0];
// Loopback has no outside market: the fixture's stated creation price stands in for it, never the hook's read.
const outsidePriceWad = String(BigInt(manifest.initialSqrtPriceX96) ** 2n * 10n ** 18n >> 192n);

/** Open trading as rehearse-flow.ts does: one public swap through PoolSwapTest, then one second on. */
async function openTrading() {
  const swapper = accounts[7];
  const artifact = await Bun.file(new URL("../../out/PoolSwapTest.sol/PoolSwapTest.json", import.meta.url)).json();
  const router = (await mined(
    wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [d.manager], account: accounts[0] }),
  )).contractAddress as Address;
  const tokenAbi = parseAbi(["function mint(address,uint256)", "function approve(address,uint256) returns(bool)"]);
  await mined(wallet.writeContract({ account: accounts[0], address: d.currencies[0], abi: tokenAbi, functionName: "mint", args: [swapper, 10n ** 18n] }));
  await mined(wallet.writeContract({ account: swapper, address: d.currencies[0], abi: tokenAbi, functionName: "approve", args: [router, 10n ** 18n] }));
  const request = {
    account: swapper,
    address: router,
    abi: parseAbi([
      "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
      "struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }",
      "struct TestSettings { bool takeClaims; bool settleUsingBurn; }",
      "function swap(PoolKey key, SwapParams params, TestSettings testSettings, bytes hookData) payable returns (int256)",
    ]),
    functionName: "swap",
    args: [
      { currency0: d.currencies[0], currency1: d.currencies[1], fee: d.fee, tickSpacing: d.tickSpacing, hooks: d.hook },
      { zeroForOne: true, amountSpecified: -(10n ** 15n), sqrtPriceLimitX96: 4295128739n + 1n },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
    ],
  } as const;
  const receipt = await mined(wallet.writeContract({ ...request, gas: await client.estimateContractGas(request) }));
  const opened = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== d.hook.toLowerCase()) return false;
    try {
      return decodeEventLog({ abi: vennorHookAbi, topics: log.topics, data: log.data }).eventName === "TradingOpened";
    } catch {
      return false;
    }
  });
  if (!opened) throw Error("first swap did not open trading");
  await testClient.setNextBlockTimestamp({ timestamp: (await client.getBlock()).timestamp + 1n });
  await testClient.mine({ blocks: 1 });
  return receipt.transactionHash;
}
try {
  const opening = hooked ? await openTrading() : undefined;
  const { decision, signed, s, config, authority, signer, revoke } = hooked
    ? await authorizeInventory(0, "600", "Intent", "100", outsidePriceWad)
    : await authorizeInventory(0);
  if (!decision.intent) throw Error("missing local intent");
  const expected = await chain.preflight(decision.intent, s);
  const leg = { intent: decision.intent, signature: signed.signature };
  const plan = {
    residualBuy: BigInt(leg.intent.minBuyAmount),
    feeQuote: BigInt(leg.intent.maxExplicitFeeQuote),
  };
  const latest = await verifyDeployment(client, manifest);
  if (!latest.ok) throw Error("local deployment drift");
  const simulated = await simulateSettlement(client, latest.value, { mode: "single", leg, plan }, solver);
  if (!simulated.ok) throw Error(JSON.stringify(simulated.errors));
  const receipt = await mined(
    wallet.writeContract({
      gas: 8_000_000n,
      account: solver,
      address: d.clearinghouse,
      abi: pairClearinghouseAbi,
      functionName: "executeSingle",
      args: [toRuntimeIntent(leg.intent), leg.signature, plan],
    }),
  );
  const settled = await readSettlementReceipt(client, d, receipt.transactionHash);
  if (!settled.ok) throw Error(JSON.stringify(settled.errors));
  const actual = settled.value.legs[0];
  if (
    actual.sold !== BigInt(expected.sold) || actual.residualBuy !== BigInt(expected.boughtGross) ||
    actual.explicitFeeQuote !== BigInt(expected.feeQuote) ||
    actual.liquidity !== BigInt(expected.liquidity) ||
    actual.chargedCostQuote !== BigInt(expected.chargedCostQuote) ||
    actual.after0 !== BigInt(expected.assetsAfter.token0) ||
    actual.after1 !== BigInt(expected.assetsAfter.token1)
  ) {
    throw Error("preflight diverged from settlement");
  }
  revoke();
  let denied = false;
  try {
    await signer.authorize(decision, s);
  } catch {
    denied = true;
  }
  if (!denied) throw Error("revocation not respected");
  if (await authority.resolve(decision) !== null) throw Error("revoked grant still available");
  const evidenceFile = file.replace(/(\.json)?$/, ".agents.json");
  await Bun.write(
    evidenceFile,
    JSON.stringify(
      {
        environment: hooked
          ? "local Anvil, controlled tokens, pair referenced by its hook, disposable curators, solver and swapper"
          : "local Anvil, controlled tokens and oracle, disposable curator and solver",
        sourceRevision: manifest.sourceRevision,
        chainId: d.chainId,
        clearinghouse: d.clearinghouse,
        ...(hooked ? { referenceSource: d.referenceSource, syntheticOutsidePriceWad: outsidePriceWad, opening } : {}),
        vault: vault.vault,
        strategy: config.strategyId,
        configHash: config.configHash,
        decisionHash: hashRecord(decision),
        digest: signed.digest,
        decisionBlock: s.market.block,
        receiptBlockHash: receipt.blockHash,
        transactionHash: receipt.transactionHash,
        transactionStatus: receipt.status,
        mode: settled.value.mode,
        actual: {
          sold: String(actual.sold),
          boughtGross: String(actual.residualBuy),
          feeQuote: String(actual.explicitFeeQuote),
          chargedCostQuote: String(actual.chargedCostQuote),
          liquidity: String(actual.liquidity),
          assetsAfter: { token0: String(actual.after0), token1: String(actual.after1) },
        },
        preflight: expected,
        revokedApprovalLookup: "denied",
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Local curator grant verified; revoked retry denied. Mined standalone settlement matched both asset balances, liquidity and charged cost:",
    actual.chargedCostQuote.toString(),
    "token1 atoms.",
  );
} finally {
  store.close();
}
