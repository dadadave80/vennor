import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseAbi,
  type WalletClient,
} from "viem";
import { foundry } from "viem/chains";
import { strategyVaultAbi, verifyDeployment } from "@vennor/sdk";
import { confirmedLP, previewExit, readLP, sendLP, subscriptionBasket } from "../lib/lp";

const [url, file] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error("A disposable loopback Anvil is required.");
const transport = http(url),
  client = createPublicClient({ chain: foundry, cacheTime: 0, transport, pollingInterval: 50 });
const wallet = createWalletClient({ chain: foundry, transport }),
  test = createTestClient({ chain: foundry, mode: "anvil", transport });
if (
  await client.getChainId() !== 31337 ||
  !(await client.request({ method: "web3_clientVersion" })).toLowerCase().includes("anvil")
) throw Error("Local Anvil required.");
const verified = await verifyDeployment(client, await Bun.file(file).json());
if (!verified.ok) throw Error(JSON.stringify(verified.errors));
const deployment = verified.value,
  [account] = await wallet.getAddresses(),
  [a, b] = deployment.vaults,
  vault = a.vault;
const ctx = { wallet: wallet as WalletClient, client, account, deployment, vault },
  snapshot = await test.snapshot();
const mint = parseAbi(["function mint(address,uint256)"]);
try {
  const opening = await readLP(ctx);
  if (!opening.setup || opening.depositsClosed) throw Error("Expected freshly seeded setup cohort.");
  const basket = subscriptionBasket(10n ** 18n, opening.assets, opening.supply);
  for (const index of [0, 1] as const) {
    await confirmedLP(
      client,
      await wallet.writeContract({
        account,
        address: deployment.currencies[index],
        abi: mint,
        functionName: "mint",
        args: [account, index === 0 ? basket.max0 : basket.max1],
      }),
    );
    await confirmedLP(client, await sendLP(ctx, { kind: "approve", basket, index }));
  }
  const deposit = await confirmedLP(client, await sendLP(ctx, { kind: "subscribe", basket }));
  const subscribed = await readLP(ctx);
  if (subscribed.shares !== opening.shares + basket.minShares) {
    throw Error("Subscription share mismatch.");
  }
  await test.setNextBlockTimestamp({ timestamp: BigInt(a.policy.depositClose) + 1n });
  await test.mine({ blocks: 1 });
  const activation = await confirmedLP(client, await sendLP(ctx, { kind: "activate" }));
  const active = await readLP(ctx);
  if (active.phase !== 1 || !active.fees || active.position.liquidity === 0n) {
    throw Error("Expected active native position and fee accounting.");
  }
  const [, , , , holderB] = await wallet.getAddresses(),
    peerShares = await client.readContract({
      address: b.vault,
      abi: strategyVaultAbi,
      functionName: "balanceOf",
      args: [holderB],
    });
  await confirmedLP(
    client,
    await wallet.writeContract({
      account: holderB,
      address: b.vault,
      abi: strategyVaultAbi,
      functionName: "exit",
      args: [peerShares, holderB, 0n, 0n],
    }),
  );
  await confirmedLP(
    client,
    await wallet.writeContract({
      account: a.curator,
      address: vault,
      abi: strategyVaultAbi,
      functionName: "setManagementPaused",
      args: [true],
    }),
  );
  await test.setNextBlockTimestamp({ timestamp: BigInt(a.policy.expiry) + 1n });
  await test.mine({ blocks: 1 });
  const restricted = await readLP(ctx);
  if (!restricted.paused || !restricted.stale || !restricted.expired) {
    throw Error("Expected all three management restrictions.");
  }
  const shares = basket.minShares, minima = await previewExit(ctx, shares, restricted.block.hash);
  const redemption = await confirmedLP(client, await sendLP(ctx, { kind: "exit", shares, minima }));
  const final = await readLP(ctx);
  if (
    final.shares !== opening.shares ||
    final.tokens[0].balance < restricted.tokens[0].balance + minima[0] ||
    final.tokens[1].balance < restricted.tokens[1].balance + minima[1]
  ) throw Error("In-kind payment mismatch.");
  console.log(
    JSON.stringify({
      chainId: 31337,
      vault,
      account,
      deposit: deposit.transactionHash,
      activation: activation.transactionHash,
      withdrawal: redemption.transactionHash,
      minima: minima.map(String),
      peerClosed: true,
      managementPaused: true,
      mandateExpired: true,
      referenceStale: true,
    }),
  );
} finally {
  await test.revert({ id: snapshot });
}
