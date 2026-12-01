import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseAbi,
  type WalletClient,
} from "viem";
import { foundry } from "viem/chains";
import { strategyVaultAbi, verifyDeployment, withGasMargin } from "@vennor/sdk";
import { curatorControl } from "../lib/curator";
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
  if (!(await readLP(ctx)).activationBlocker?.includes("approve opening")) {
    throw Error("Expected activation to wait for the curator's opening consent.");
  }
  const consent = await confirmedLP(
    client,
    await curatorControl(client, wallet as WalletClient, deployment, a.curator, vault, "approve-open"),
  );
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
  const peerExit = {
    account: holderB,
    address: b.vault,
    abi: strategyVaultAbi,
    functionName: "exit",
    args: [peerShares, holderB, 0n, 0n],
  } as const;
  await confirmedLP(
    client,
    await wallet.writeContract({ ...peerExit, gas: withGasMargin(await client.estimateContractGas(peerExit)) }),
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
  const restricted = await readLP(ctx), hookReference = deployment.referenceSource === "hook";
  // The external test oracle keeps its seeding time and ages past oracleMaxAge. No swap runs in this
  // journey, so the hook's trading never opens and its read() reports the current second.
  if (hookReference) {
    if (!restricted.paused || !restricted.expired || restricted.stale || restricted.reference?.[2] !== restricted.block.timestamp) {
      throw Error("Expected pause and expiry with a fresh hook reference.");
    }
  } else if (!restricted.paused || !restricted.stale || !restricted.expired) {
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
      openConsent: consent.transactionHash,
      activation: activation.transactionHash,
      withdrawal: redemption.transactionHash,
      minima: minima.map(String),
      peerClosed: true,
      managementPaused: true,
      mandateExpired: true,
      referenceSource: deployment.referenceSource,
      referenceStale: restricted.stale,
    }),
  );
} finally {
  await test.revert({ id: snapshot });
}
