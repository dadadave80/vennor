// Invoked by scripts/rehearse_workspace_fork.py with a newly deployed, local-only pair.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { createPublicClient, erc20Abi, http, keccak256, parseEther, parseEventLogs } from "viem";
import {
  hookMask,
  pairClearinghouseAbi,
  strategyVaultAbi,
  vennorFactoryAbi,
  vennorHookAbi,
} from "@vennor/sdk";
import { currentDeployment, openSession } from "../lib/client";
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

const [url, broadcastFile, manifestFile, outputFile] = process.argv.slice(2);
assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const client = createPublicClient({
  transport: http(url, { retryCount: 0 }),
  cacheTime: 0,
  pollingInterval: 100,
});
const rpc = (method, params = []) => client.request({ method, params });
assert.match(await rpc("web3_clientVersion"), /anvil/i);
assert.equal(await client.getChainId(), 1301);
const forkBlock = await client.getBlock({ blockNumber: BigInt(publicDeployment.snapshot.blockNumber) });
assert.equal(forkBlock.hash, publicDeployment.snapshot.blockHash);
const [curator, trader, solver, lp] = await rpc("eth_accounts");
assert.equal(new Set([curator, trader, solver, lp]).size, 4);

const run = await Bun.file(broadcastFile).json();
const hook = run.returns.hook.value, factory = run.returns.factory.value;
assert.notEqual(hook.toLowerCase(), publicDeployment.hook.toLowerCase());
const read = (address, abi, functionName, args = []) =>
  client.readContract({ address, abi, functionName, args });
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
  const vault = await read(hook, vennorHookAbi, "vaults", [slot]);
  const [authority, policy, policyHash] = await Promise.all(
    ["curator", "mandate", "policyHash"].map((name) => read(vault, strategyVaultAbi, name)),
  );
  assert.equal(authority.toLowerCase(), curator.toLowerCase());
  return { vault, curator: authority, policy, policyHash };
}));
const vault = vaults[0].vault;
const [clearinghouse, poolId, key] = await Promise.all(
  ["clearinghouse", "poolId", "poolKey"].map((name) => read(vault, strategyVaultAbi, name)),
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
  hook,
  ...vaults.map((v) => v.vault),
];
function json(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v, 2);
}
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const sourceDirty = !!execFileSync("git", [
  "status",
  "--porcelain",
  "--",
  "src",
  "script",
  "web",
  "sdk",
  "scripts",
], { encoding: "utf8" }).trim();
const environment = "Disposable Anvil · Unichain Sepolia fork";
const manifest = JSON.parse(json({
  chainId: 1301,
  sourceRevision,
  environment,
  factory,
  manager,
  oracle: hook,
  factoryOracle,
  clearinghouse,
  hook,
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
}));
await writeFile(manifestFile, json(manifest));
const config = { manifest, sourceRevision, environment, publicNetwork: false };
const sessions = await Promise.all([curator, trader, solver, lp].map((account) =>
  openSession(
    {
      request: ({ method, params }) =>
        ["eth_accounts", "eth_requestAccounts"].includes(method)
          ? Promise.resolve([account])
          : rpc(method, params),
    },
    config,
    true,
  )
));
const [managerSession, traderSession, solverSession, lpSession] = sessions;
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
async function swap(name, zeroForOne, amountIn) {
  const quote = await traderQuote(traderSession, zeroForOne, amountIn);
  // Preserve the reviewed deadline while each of the two bounded approvals confirms.
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await traderState(traderSession, zeroForOne);
    const step = approvalStep(state, amountIn, quote.deadline);
    const receipt = await mined(name + "-" + step, submitSwapStep(traderSession, quote, step));
    if (step === "swap") {
      const outcome = tradeOutcome(receipt, d, trader, zeroForOne);
      assert(outcome.received >= quote.minimum);
      return outcome;
    }
  }
  throw Error("Swap did not complete after both allowances.");
}

for (const token of currencies) {
  for (const receiver of [trader, solver, lp]) {
    await mined(
      "fund-demo-account",
      wallet.writeContract({
        chain: wallet.chain,
        account: curator,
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
const amountIn = parseEther("0.25");
const trade = await swap("fill", false, amountIn);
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

const report = {
  environment,
  sourceRevision,
  sourceDirty,
  chainId: 1301,
  upstreamBlock: String(forkBlock.number),
  upstreamHash: forkBlock.hash,
  deployment: manifest,
  roles: { curator, trader, solver, lp },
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
  },
};
const temporary = outputFile + "." + randomUUID() + ".tmp";
await writeFile(temporary, json(report) + "\n", { flag: "wx" });
await rename(temporary, outputFile);
assert.equal(await rpc("evm_revert", [stage]), true);
console.log(
  "Verified LP deposit, opening gates, both trader approvals, a public-swap fill, two signatures, solver settlement and partial LP exit.",
);
console.log("Funded demo seats", { curator, trader, solver, lp });
