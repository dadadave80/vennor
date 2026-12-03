// Invoked by script/rehearse_workspace_fork.py with newly deployed, local-only pairs:
//   bun web/scripts/rehearse-fork-workspace.mjs <rpc> <broadcast> <manifest> <cohort manifest> <receipts>
// After a public DeployUnichainDemo broadcast, the operator writes both manifests without the rehearsal:
//   bun web/scripts/rehearse-fork-workspace.mjs --manifests <rpc> <broadcast> <manifest> <cohort manifest>
// With the rehearsal fork and a local relay running, the fork curator posts one public solver request:
//   bun web/scripts/rehearse-fork-workspace.mjs --public-room <rpc> <manifest> <relay origin>
// It is a curator request on vault B, where the keeper rests nothing: the fork curator awards it by hand.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createPublicClient, erc20Abi, http, keccak256, parseAbiItem, parseEther, parseEventLogs } from "viem";
import {
  hookMask,
  keeperCentre,
  keeperRecipe,
  keeperSellsToken0,
  keeperTerms,
  pairClearinghouseAbi,
  strategyVaultAbi,
  validateDeploymentManifest,
  vennorFactoryAbi,
  vennorHookAbi,
} from "@vennor/sdk";
import { currentDeployment, openSession } from "../lib/client";
import { signExternalRfq } from "../lib/external-solver";
import { dripState, faucetAbi } from "../lib/faucet";
import {
  approveSolver,
  curatorControl,
  draftIntent,
  executeReviewed,
  managementState,
  postOrder,
  recoverOrder,
  reviewOrder,
  signInstruction,
  solverReview,
} from "../lib/curator";
import { confirmedLP, previewExit, readLP, sendLP, subscriptionBasket } from "../lib/lp";
import { readPair } from "../lib/pair-observer";
import { approvalStep, submitSwapStep, tradeOutcome, traderQuote, traderState } from "../lib/trader";
import publicDeployment from "../../deployments/1301/flow-pair.json";

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") ? args.shift() : "--rehearse";
assert(["--rehearse", "--manifests", "--public-room"].includes(mode), "Unknown mode " + mode);
const url = args[0];
const client = createPublicClient({
  transport: http(url, { retryCount: mode === "--manifests" ? 3 : 0 }),
  cacheTime: 0,
  pollingInterval: 100,
});
const rpc = (method, params = []) => client.request({ method, params });
const read = (address, abi, functionName, args = []) =>
  client.readContract({ address, abi, functionName, args });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
function json(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v, 2);
}
assert.equal(await client.getChainId(), 1301);
const anvil = /anvil/i.test(await rpc("web3_clientVersion"));
const environment = anvil ? "Disposable Anvil · Unichain Sepolia fork" : "Unichain Sepolia · public testnet";
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

if (mode === "--public-room") {
  const [, manifestFile, relay] = args;
  assert(anvil, "Post the rehearsal room only to the local fork's relay.");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const [curator] = await rpc("eth_accounts");
  const config = { manifest, sourceRevision: manifest.sourceRevision, environment, publicNetwork: false };
  const session = await openSession(unlocked(curator), config, true);
  const d = await currentDeployment(client, session.deployment);
  // Vault B: while the keeper's order rests on vault A, the clearinghouse settles no other request there.
  const vault = d.vaults[1].vault;
  assert(same(d.vaults[1].curator, curator), "The fork curator must be the first unlocked account.");
  const state = await managementState(client, d, vault);
  // The keeper's terms (sdk/src/keeper-recipe.ts): an hour, which gives visiting solvers time to quote, the keeper's
  // size, which one faucet drip (5 of each token) covers with headroom, its side and its band centred on the reference.
  // A random nonce (the keeper's equals validAfter) keeps it from reading as the keeper's request: the keeper awards
  // only the flow it rests.
  if (BigInt(d.vaults[1].policy.expiry) < state.time + keeperRecipe.ttl) throw Error("The mandate ends within the hour.");
  const idle = await Promise.all(d.currencies.map((token) => read(token, erc20Abi, "balanceOf", [vault])));
  const sellToken0 = keeperSellsToken0({
    referenceTick: state.reference[1], referencePriceWad: state.reference[0], idle, assets: state.assets,
  });
  const intent = {
    ...draftIntent(d, state, BigInt("0x" + randomUUID().replaceAll("-", ""))),
    deadline: String(state.time + keeperRecipe.ttl),
    sellToken0,
    sellAmount: String(keeperRecipe.sellAmount),
    maxActionCostQuote: String(keeperRecipe.maxActionCost),
    ...Object.fromEntries(Object.entries(keeperTerms(keeperCentre(state.reference[0]), sellToken0, keeperRecipe.sellAmount))
      .map(([key, value]) => [key, String(value)])),
  };
  const rfq = await signExternalRfq(session, intent);
  const response = await fetch(new URL("/api/solver-rfqs", relay), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vennor-public": "1",
      "x-vennor-create-key": randomBytes(32).toString("hex"),
    },
    body: JSON.stringify(rfq),
  });
  const body = await response.json().catch(() => ({}));
  assert.equal(response.status, 201, "Relay refused the public request: " + JSON.stringify(body));
  console.log("Posted public curator request", body.id, "for vault", vault, "until", new Date(Number(intent.deadline) * 1000).toISOString());
  console.log("The fork curator awards its quotes at", new URL("/workspace?role=curator&vault=B#invite=" + body.id, relay).href);
  process.exit(0);
}

const [, broadcastFile, manifestFile, cohortFile, outputFile] = args;
const run = await Bun.file(broadcastFile).json();
const hook = run.returns.hook.value, factory = run.returns.factory.value;
assert.notEqual(hook.toLowerCase(), publicDeployment.hook.toLowerCase());
const payer = run.transactions[0].transaction.from;
const created = parseEventLogs({
  abi: [parseAbiItem(
    "event PairCreated(bytes32 indexed deploymentId, address indexed payer, address clearinghouse, address hook, address vaultA, address vaultB, bytes32 poolId)",
  )],
  logs: run.receipts.flatMap((r) => r.logs).filter((l) => same(l.address, factory)),
});
assert.equal(created.length, 2, "Expected the trading pair and the cohort pair.");
assert(same(created[0].args.hook, hook), "The first pair is the trading pair.");
const cohortHook = created[1].args.hook;
const faucet = run.transactions.find((t) => t.transactionType === "CREATE" && t.contractName === "DemoFaucet")
  ?.contractAddress;
assert(faucet, "The broadcast deployed no DemoFaucet.");
await checkFaucetAbi();

async function manifestFor(pairHook, extra) {
  const [
    manager,
    currency0,
    currency1,
    factoryOracle,
    ClearinghouseDeployer,
    HookDeployer,
    VaultDeployer,
    buildId,
  ] = await Promise.all(
    [
      "manager",
      "currency0",
      "currency1",
      "oracle",
      "clearinghouseDeployer",
      "hookDeployer",
      "vaultDeployer",
      "buildId",
    ]
      .map((name) => read(factory, vennorFactoryAbi, name)),
  );
  const vaults = await Promise.all([0n, 1n].map(async (slot) => {
    const vault = await read(pairHook, vennorHookAbi, "vaults", [slot]);
    const [authority, policy, policyHash] = await Promise.all(
      ["curator", "mandate", "policyHash"].map((name) => read(vault, strategyVaultAbi, name)),
    );
    return { vault, curator: authority, policy, policyHash };
  }));
  const [clearinghouse, poolId, key] = await Promise.all(
    ["clearinghouse", "poolId", "poolKey"].map((name) => read(vaults[0].vault, strategyVaultAbi, name)),
  );
  const currencies = [currency0, currency1];
  const helpers = { ClearinghouseDeployer, HookDeployer, VaultDeployer };
  const contracts = [
    manager,
    ...currencies,
    factoryOracle,
    factory,
    ...Object.values(helpers),
    clearinghouse,
    pairHook,
    ...vaults.map((v) => v.vault),
  ];
  const manifest = JSON.parse(json({
    chainId: 1301,
    sourceRevision,
    environment,
    factory,
    manager,
    oracle: pairHook,
    factoryOracle,
    clearinghouse,
    hook: pairHook,
    poolId,
    fee: key.fee,
    tickSpacing: key.tickSpacing,
    blockHash: run.receipts.at(-1).blockHash,
    currencies,
    decimals: await Promise.all(currencies.map((token) => read(token, erc20Abi, "decimals"))),
    helpers,
    buildId,
    hookMask,
    eip712Domain: await read(clearinghouse, pairClearinghouseAbi, "eip712Domain"),
    vaults,
    runtimeCodeHashes: Object.fromEntries(
      await Promise.all(contracts.map(async (a) => [a, keccak256(await client.getCode({ address: a }))])),
    ),
    faucet,
    ...extra,
  }));
  const valid = validateDeploymentManifest(manifest);
  assert(valid.ok, "Invalid manifest field " + valid.errors?.[0]?.path);
  return manifest;
}

/** The compiled faucet must implement every item of the ABI the web app calls. */
async function checkFaucetAbi() {
  const artifact = JSON.parse(await readFile(new URL("../../out/DemoFaucet.sol/DemoFaucet.json", import.meta.url), "utf8"));
  const shape = (item) => json({
    type: item.type,
    name: item.name,
    stateMutability: item.stateMutability ?? null,
    inputs: (item.inputs ?? []).map((p) => p.type),
    outputs: (item.outputs ?? []).map((p) => p.type),
  });
  const compiled = new Set(artifact.abi.map(shape));
  for (const item of faucetAbi) assert(compiled.has(shape(item)), "DemoFaucet does not match web/lib/faucet.ts: " + item.name);
  assert.notEqual(await client.getCode({ address: faucet }), undefined, "The faucet has no code.");
}

// The keeper holds the curator key of the trading pair's vaults.
const manifest = await manifestFor(hook, { keeper: (await read(await read(hook, vennorHookAbi, "vaults", [1n]), strategyVaultAbi, "curator")) });
const cohortManifest = await manifestFor(cohortHook, {});
await writeFile(manifestFile, json(manifest));
await writeFile(cohortFile, json(cohortManifest));
if (mode === "--manifests") {
  console.log("Wrote the trading manifest to", manifestFile, "and the cohort manifest to", cohortFile);
  console.log({ hook, cohortHook, faucet, keeper: manifest.keeper, factory, payer });
  process.exit(0);
}

assert(anvil, "The rehearsal runs only on a loopback Anvil fork.");
assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const forkBlock = await client.getBlock({ blockNumber: BigInt(publicDeployment.snapshot.blockNumber) });
assert.equal(forkBlock.hash, publicDeployment.snapshot.blockHash);
const [curator, trader, solver, lp, stranger] = await rpc("eth_accounts");
assert.equal(new Set([curator, trader, solver, lp, stranger, payer]).size, 6, "The payer must not hold a seat.");
for (const pair of [manifest, cohortManifest]) {
  assert(pair.vaults.every((v) => same(v.curator, curator)), "Each vault's curator is the first unlocked account.");
}
const vaults = manifest.vaults, vault = vaults[0].vault, clearinghouse = manifest.clearinghouse;
const currencies = manifest.currencies;
const sourceDirty = !!execFileSync("git", [
  "status",
  "--porcelain",
  "--",
  "src",
  "script",
  "web",
  "sdk",
], { encoding: "utf8" }).trim();
function unlocked(account) {
  return {
    request: ({ method, params }) =>
      ["eth_accounts", "eth_requestAccounts"].includes(method)
        ? Promise.resolve([account])
        : rpc(method, params),
  };
}
const config = { manifest, sourceRevision, environment, publicNetwork: false };
const cohortConfig = { manifest: cohortManifest, sourceRevision, environment, publicNetwork: false };
const sessions = await Promise.all(
  [curator, trader, solver, lp, stranger].map((account) => openSession(unlocked(account), config, true)),
);
const [managerSession, traderSession, solverSession, lpSession, strangerSession] = sessions;
const d = managerSession.deployment, wallet = managerSession.wallet;
const receipts = [];
async function mined(action, request) {
  const receipt = await confirmedLP(client, await request);
  receipts.push({ action, receipt });
  return receipt;
}
async function advance(seconds) {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine");
}
async function swap(name, zeroForOne, amountIn, session = traderSession) {
  const quote = await traderQuote(session, zeroForOne, amountIn);
  // Preserve the reviewed deadline while each of the two bounded approvals confirms.
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await traderState(session, zeroForOne);
    const step = approvalStep(state, amountIn, quote.deadline);
    const receipt = await mined(name + "-" + step, submitSwapStep(session, quote, step));
    if (step === "swap") {
      assert.equal(receipt.status, "success");
      const outcome = tradeOutcome(receipt, d, session.account, zeroForOne);
      assert(outcome.received >= quote.minimum);
      return outcome;
    }
  }
  throw Error("Swap did not complete after both allowances.");
}

for (const token of currencies) {
  for (const receiver of [curator, trader, solver, lp]) {
    await mined(
      "fund-demo-account",
      wallet.writeContract({
        chain: wallet.chain,
        account: payer,
        address: token,
        abi: erc20Abi,
        functionName: "transfer",
        args: [receiver, parseEther("20")],
      }),
    );
  }
}
const lpContext = { ...lpSession, vault };
const seed = await readLP(lpContext), basket = subscriptionBasket(parseEther("1"), seed.assets, seed.supply);
for (const index of [0, 1]) await mined("lp-approve", sendLP(lpContext, { kind: "approve", index, basket }));
await mined("lp-deposit", sendLP(lpContext, { kind: "subscribe", basket }));
const deposited = await readLP(lpContext);
assert.equal(deposited.shares, basket.minShares);
const timeToClose = Number(BigInt(d.vaults[0].policy.depositClose) - deposited.block.timestamp);
await advance(Math.max(timeToClose, 0) + 1);
for (const { vault: address } of vaults) {
  await mined("curator-consent", curatorControl(client, wallet, d, curator, address, "approve-open"));
  await mined("activate", sendLP({ ...managerSession, vault: address }, { kind: "activate" }));
}
assert((await readPair(client, config)).vaults.every((v) => v.phase === "Active"));
const opening = await swap("opening", true, parseEther("0.001"));
assert.equal(opening.fills.length, 0);
await advance(Number(d.vaults[0].policy.minRebalanceInterval) + 1);
const stage = await rpc("evm_snapshot");
const state = await managementState(client, await currentDeployment(client, d), vault);
const intent = {
  ...draftIntent(d, state, 401n),
  sellAmount: String(parseEther("3")),
  minBuyAmount: String(parseEther("2.97")),
  minPriceWad: String(parseEther("0.99")),
  maxPriceWad: String(parseEther("1.01")),
};
const order = await reviewOrder(client, d, intent);
const posted = await mined("flow-post", postOrder(client, wallet, d, curator, intent, order.preview.digest));
assert.deepEqual(await recoverOrder(client, d, vault, posted.transactionHash), intent);
await advance(3);
// A stranger holding only gas ETH claims demo tokens from the faucet and fills the resting order.
// The fork's clock trails the wall clock, so cooldowns are judged at chain time.
const chainNow = async () => (await client.getBlock()).timestamp;
const fresh = await dripState(client, faucet, stranger, await chainNow());
assert(fresh.ready && fresh.amounts.token0Amount === parseEther("5") && fresh.amounts.token1Amount === parseEther("5"));
assert.equal(fresh.amounts.ethAmount, 0n);
await mined(
  "stranger-drip",
  strangerSession.wallet.writeContract({
    chain: strangerSession.wallet.chain,
    account: stranger,
    address: faucet,
    abi: faucetAbi,
    functionName: "drip",
  }),
);
for (const token of currencies) assert.equal(await read(token, erc20Abi, "balanceOf", [stranger]), parseEther("5"));
const cooling = await dripState(client, faucet, stranger, await chainNow());
assert(!cooling.ready && !cooling.empty && cooling.nextAt > 0n);
const amountIn = parseEther("0.25");
const trade = await swap("fill", false, amountIn, strangerSession);
assert.equal(trade.fills.length, 1);
const [fill] = trade.fills;
assert.equal(fill.vault.toLowerCase(), vault.toLowerCase());
assert(fill.sold > 0n && fill.sold < BigInt(intent.sellAmount));
const signed = await signInstruction(client, wallet, curator, d, intent, solver, "independent");
const review = await solverReview(client, d, [signed], solver);
for (const [index, funding] of review.funding.entries()) {
  if (funding.required > funding.allowance) {
    await mined("solver-approval", approveSolver(client, solverSession.wallet, d, solver, review, index));
  }
}
const quote = await solverReview(client, d, [signed], solver);
const settlement = await mined(
  "single-settlement",
  executeReviewed(client, solverSession.wallet, d, solver, quote),
);
const [credit] = parseEventLogs({
  abi: pairClearinghouseAbi,
  eventName: "FlowSettled",
  logs: settlement.logs.filter((l) => l.address.toLowerCase() === clearinghouse.toLowerCase()),
});
assert.equal(credit.args.flowSell, fill.sold);
assert.equal(credit.args.flowBuy, fill.bought);
assert.equal((await readLP(lpContext)).epoch, deposited.epoch + 2n);
const shares = deposited.shares / 2n, minima = await previewExit(lpContext, shares);
await mined("lp-partial-exit", sendLP(lpContext, { kind: "exit", shares, minima }));
assert.equal((await readLP(lpContext)).shares, deposited.shares - shares);
const cohortContext = { ...(await openSession(unlocked(lp), cohortConfig, true)), vault: cohortManifest.vaults[0].vault };
const cohortSeed = await readLP(cohortContext);
const cohortBasket = subscriptionBasket(parseEther("1"), cohortSeed.assets, cohortSeed.supply);
for (const index of [0, 1]) {
  await mined("cohort-approve", sendLP(cohortContext, { kind: "approve", index, basket: cohortBasket }));
}
await mined("cohort-deposit", sendLP(cohortContext, { kind: "subscribe", basket: cohortBasket }));
assert.equal((await readLP(cohortContext)).shares, cohortBasket.minShares);

const report = {
  environment,
  sourceRevision,
  sourceDirty,
  chainId: 1301,
  upstreamBlock: String(forkBlock.number),
  upstreamHash: forkBlock.hash,
  deployment: manifest,
  cohort: cohortManifest,
  roles: { curator, trader, solver, lp, stranger, payer },
  receipts,
  deploymentReceipts: run.receipts,
  outcome: {
    orderSize: intent.sellAmount,
    swapInput: amountIn,
    swapOutput: trade.received,
    vaultSold: fill.sold,
    vaultBought: fill.bought,
    solverResidual: BigInt(intent.sellAmount) - fill.sold,
    lpSharesRemaining: deposited.shares - shares,
    cohortShares: cohortBasket.minShares,
  },
};
const temporary = outputFile + "." + randomUUID() + ".tmp";
await writeFile(temporary, json(report) + "\n", { flag: "wx" });
await rename(temporary, outputFile);
assert.equal(await rpc("evm_revert", [stage]), true);
console.log(
  "Verified LP deposit, opening gates, both trader approvals, a faucet drip and a stranger's public-swap fill, two signatures, solver settlement, partial LP exit and a cohort deposit.",
);
console.log("Funded demo seats", { curator, trader, solver, lp, faucet, cohortHook });
