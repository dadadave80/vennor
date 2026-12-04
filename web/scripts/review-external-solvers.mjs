// Run only against the disposable fixture started by rehearse_workspace_fork.py --keep-alive.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createPublicClient, formatUnits, getAddress, http, parseEther } from "viem";
import { hashIntent, verifyDeployment, externalQuoteDigest } from "@vennor/sdk";
import { openSession } from "../lib/client";
import { draftIntent, managementState, postOrder, reviewOrder } from "../lib/curator";
import { externalReceipt } from "../lib/external-solver";
import { confirmedLP } from "../lib/lp";
import { approvalStep, submitSwapStep, tradeOutcome, traderQuote, traderState } from "../lib/trader";
import publicPair from "../../deployments/1301/flow-pair.json";

const [app, rpc, manifestPath, output, mode = "relay"] = process.argv.slice(2);
assert([app, rpc].every(value => /^http:\/\/127\.0\.0\.1:\d+$/.test(value)) && app !== rpc);
assert(output && ["relay", "portable", "prepare"].includes(mode), "Pass app, loopback RPC, fork manifest, output and relay, portable or prepare.");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
assert.equal(manifest.environment, "Disposable Anvil · Unichain Sepolia fork");
assert.notEqual(manifest.hook.toLowerCase(), publicPair.hook.toLowerCase());
const client = createPublicClient({ cacheTime: 0, pollingInterval: 200, transport: http(rpc, { retryCount: 0 }) });
const request = (method, params = []) => client.request({ method, params });
async function assertLocalFork() {
  const [version, chain, info, anchor] = await Promise.all([
    request("web3_clientVersion"), client.getChainId(), request("anvil_nodeInfo"),
    client.getBlock({ blockNumber: BigInt(publicPair.snapshot.blockNumber) }),
  ]);
  assert(/anvil/i.test(version) && chain === 1301 && info.forkConfig?.forkBlockNumber === publicPair.snapshot.blockNumber);
  assert.equal(anchor.hash, publicPair.snapshot.blockHash);
}
await assertLocalFork();
const deployment = await verifyDeployment(client, manifest);
assert(deployment.ok);
const d = deployment.value;
const pair = await (await fetch(app + "/api/pair")).json();
assert(pair.publicNetwork === false && pair.tradingOpen && pair.hook.toLowerCase() === d.hook.toLowerCase());
const config = { manifest, environment: manifest.environment, sourceRevision: manifest.sourceRevision, publicNetwork: false };
const accounts = (await request("eth_accounts")).slice(0, 4).map(value => getAddress(value));
assert.equal(accounts[0], getAddress(d.vaults[0].curator));
const session = account => openSession({ request: ({ method, params }) =>
  ["eth_accounts", "eth_requestAccounts"].includes(method) ? Promise.resolve([account]) : request(method, params) }, config, true);
const snapshot = await request("evm_snapshot");
let browser;
let activePage;
let retainPreparedOrder = false;
let stage = "Open the resting order";
async function rehearse() {
  const curator = await session(accounts[0]), trader = await session(accounts[1]);
  const terms = { ...draftIntent(d, await managementState(client, d, d.vaults[0].vault), BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))),
    sellAmount: String(parseEther("3")), minBuyAmount: String(parseEther("2.97")),
    minPriceWad: String(parseEther("0.99")), maxPriceWad: String(parseEther("1.01")) };
  // The verified deployment head may advance during startup. Set the demo window using chain time.
  const head = await client.getBlock();
  terms.validAfter = String(head.timestamp);
  const window = head.timestamp + (mode === "prepare" ? 86400n : 900n);
  const mandateExpiry = BigInt(d.vaults[0].policy.expiry);
  terms.deadline = String(window < mandateExpiry ? window : mandateExpiry);
  const reviewed = await reviewOrder(client, d, terms);
  const posting = await confirmedLP(client, await postOrder(client, curator.wallet, d, curator.account, terms, reviewed.preview.digest));
  const input = parseEther("0.25");
  const swapQuote = await traderQuote(trader, false, input);
  let swap, fill;
  for (let n = 0; n < 3; n++) {
    const step = approvalStep(await traderState(trader, false), input, swapQuote.deadline);
    const receipt = await confirmedLP(client, await submitSwapStep(trader, swapQuote, step));
    if (step === "swap") { swap = receipt; [fill] = tradeOutcome(receipt, d, accounts[1], false).fills; break; }
  }
  assert(fill && fill.sold > 0n && fill.bought === input);
  const remaining = BigInt(terms.sellAmount) - fill.sold;
  if (mode === "prepare") {
    // Advance the disposable chain only on transactions while the presenter is away.
    await request("anvil_setIntervalMining", [0]);
    await request("anvil_setBlockTimestampInterval", [1]);
    await request("evm_setAutomine", [true]);
    const curatorUrl = app + "/workspace?role=curator&openingTx=" + posting.transactionHash;
    await writeFile(output, JSON.stringify({ curatorUrl, postingHash: posting.transactionHash,
      swapHash: swap.transactionHash, remainingSell: String(remaining) }, null, 2) + "\n");
    retainPreparedOrder = true;
    console.log("Prepared a partial fill for the live demo:", curatorUrl);
    return;
  }
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const approvedTargets = [d.clearinghouse, ...d.currencies].map(address => address.toLowerCase());
  const signatures = [], broadcasts = [], posts = [];
  async function seat(account, role, url) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 920 }, serviceWorkers: "block" });
    const page = await context.newPage();
    activePage = page;
    page.setDefaultTimeout(30000);
    if (mode === "portable") await page.route("**/api/solver-rfqs**", route => route.fulfill({ json: { available: false } }));
    page.on("request", req => {
      if (req.method() === "POST" && req.url().includes("/api/solver-rfqs")) posts.push(req.postData() ?? "");
    });
    page.on("response", res => {
      if (res.url().includes("/api/solver-rfqs") && res.status() >= 400) console.warn("Solver relay HTTP status", res.status());
    });
    await page.exposeBinding("rehearsalRpc", async ({ frame }, method, params = []) => {
      assert(frame === page.mainFrame() && new URL(frame.url()).origin === app);
      if (["eth_accounts", "eth_requestAccounts"].includes(method)) return [account];
      if (["eth_signTypedData_v4", "eth_sendTransaction"].includes(method)) {
        await assertLocalFork();
        if (method === "eth_signTypedData_v4") {
          assert.equal(getAddress(params[0]), account);
          const t = typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
          assert.equal(getAddress(t.domain.verifyingContract), getAddress(d.clearinghouse));
          assert.equal(Number(t.domain.chainId), 1301);
          const exchange = t.domain.name === "Vennor Solver RFQ" && t.message.deploymentBlockHash === d.blockHash;
          if (role === "solver") assert(exchange && t.primaryType === "VennorQuote" && getAddress(t.message.solver) === account);
          else assert(exchange ? ["VennorRfq", "VennorAward"].includes(t.primaryType) :
            t.domain.name === "VennorClearinghouse" && t.primaryType === "Intent");
          signatures.push({ account, type: t.primaryType });
        } else {
          const tx = params[0];
          assert(role === "solver" && getAddress(tx.from) === account && BigInt(tx.value ?? 0) === 0n && approvedTargets.includes(tx.to.toLowerCase()));
          const hash = await request(method, params);
          broadcasts.push({ account, hash });
          return hash;
        }
      } else {
        assert(["eth_chainId","eth_call","eth_blockNumber","eth_estimateGas","eth_gasPrice","eth_maxPriorityFeePerGas","eth_feeHistory",
          "eth_getTransactionCount","eth_getBalance","eth_getBlockByHash","eth_getBlockByNumber","eth_getCode","eth_getStorageAt",
          "eth_getLogs","eth_getTransactionReceipt","eth_getTransactionByHash","eth_newFilter","eth_getFilterChanges","eth_uninstallFilter"].includes(method));
      }
      return request(method, params);
    });
    await page.addInitScript(() => {
      const provider = { request: ({ method, params }) => window.rehearsalRpc(method, params), on() {}, removeListener() {} };
      window.addEventListener("eip6963:requestProvider", () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
        detail: { info: { uuid: "5d5133d5-ab96-407d-a1e7-3d18b3226797", name: "Vennor fork wallet", rdns: "local.vennor.fork",
          icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" }, provider },
      })));
    });
    await page.goto(url ?? app + "/workspace?role=" + role + "&openingTx=" + posting.transactionHash);
    await page.getByRole("button", { name: "Refresh", exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Vennor fork wallet/i }).click();
    await page.getByRole("button", { name: /^Wallet account/i }).waitFor();
    return page;
  }
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  async function download(page, label) {
    const [file] = await Promise.all([page.waitForEvent("download"), button(page, label).click()]);
    return JSON.parse(await readFile(await file.path(), "utf8"));
  }
  const upload = (page, label, value) => page.getByLabel(label, { exact: true }).setInputFiles({
    name: "vennor-handoff.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)),
  });
  stage = "Publish curator request";
  const manager = await seat(accounts[0], "curator");
  assert.equal(await manager.getByLabel("Order posting transaction").inputValue(), posting.transactionHash);
  await button(manager, "Load confirmed terms").click();
  await manager.getByText(/Original terms loaded/).waitFor();
  await button(manager, "Sign request for quotes").click();
  const invitation = manager.getByLabel("Solver invitation", { exact: true });
  await invitation.waitFor();
  const invite = await invitation.inputValue();
  assert.equal(new URL(invite).origin, app);
  assert(mode === "portable" ? invite.includes("#rfq=") : invite.includes("#invite="));
  const quotes = [], solvers = [];
  for (const [account, payment] of [[accounts[3], "2.735"], [accounts[2], "2.75"]]) {
    stage = "Independent solver bid from " + account;
    const solver = await seat(account, "solver", invite);
    solvers.push(solver);
    await button(solver, "Open solver invitation").click();
    await solver.getByLabel(/^Payment for the remainder/).fill(payment);
    await button(solver, "Sign solver quote").click();
    const q = await download(solver, "Download signed quote");
    assert.equal(BigInt(q.remainingSell), remaining);
    assert.equal(BigInt(q.offeredBuy), parseEther(payment));
    assert.equal(getAddress(q.solver), account);
    quotes.push(q);
    if (mode === "portable") await upload(manager, "Import solver quote", q);
  }
  stage = "Compare both bids and award";
  if (mode === "relay") await button(manager, "Refresh quotes").click();
  const offers = manager.getByRole("radio", { name: /Select quote from/i });
  await offers.nth(1).waitFor();
  assert.equal(await offers.count(), 2);
  await manager.getByRole("radio", { name: new RegExp("Select quote from " + accounts[2], "i") }).check();
  for (const width of [390, 320, 1400]) {
    await manager.setViewportSize({ width, height: 920 });
    assert(await manager.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Quote desk overflow at " + width);
  }
  await button(manager, "Authorize selected quote").click();
  if (mode === "relay") {
    await manager.getByRole("heading", { name: "Award delivered" }).waitFor();
    await manager.getByText("Send it out of band instead", { exact: true }).click();
  }
  const packet = await download(manager, "Download private settlement packet");
  assert.equal(packet.request.intentDigest, hashIntent(terms, d.domain));
  assert.equal(packet.award.quoteDigest, externalQuoteDigest(quotes[1], d));
  const winner = solvers[1];
  stage = "Fund and settle the accepted bid";
  await upload(winner, "Import settlement packet", packet);
  await button(winner, "Approve exact payment").click();
  await button(winner, "Simulate and settle").click();
  await winner.getByText("Settlement confirmed", { exact: true }).waitFor();
  assert.equal(broadcasts.length, 2);
  const settlement = await externalReceipt(client, d, packet.request, packet.quote, broadcasts[1].hash);
  assert.equal(settlement.remainingSell, remaining.toString());
  assert.equal(settlement.paidBuy, String(parseEther("2.75")));
  assert.equal(settlement.flowBuy, String(input));
  assert(!settlement.quoteExpiredAtInclusion);
  stage = "Curator verifies the receipt in the original browser";
  await manager.getByLabel("Settlement transaction hash", { exact: true }).fill(settlement.hash);
  await button(manager, "Verify settlement").click();
  await manager.getByText("Settlement confirmed", { exact: true }).waitFor();
  assert.equal(signatures.filter(s => s.type === "VennorQuote").length, 2);
  assert.equal(signatures.length, 5);
  // The relay holds the award for the winning wallet only; in portable mode nothing executable leaves the browser.
  if (mode !== "relay") assert(posts.every(body => !body.includes(packet.award.signature) && !body.includes(packet.award.awardSignature)));
  if (mode === "relay") assert(posts.some(body => body.includes(quotes[0].signature)) && posts.some(body => body.includes(quotes[1].signature)));
  const report = { schema: "vennor-solver-rehearsal/1", environment: manifest.environment, transport: mode,
    chainId: d.chainId, forkBlock: publicPair.snapshot.blockNumber, forkBlockHash: publicPair.snapshot.blockHash,
    deploymentBlockHash: d.blockHash, clearinghouse: d.clearinghouse, vault: terms.vault, curator: accounts[0],
    symbols: ["VDB","VDA"], decimals: d.decimals, intentDigest: packet.request.intentDigest, sellAmount: terms.sellAmount,
    minimumBuy: terms.minBuyAmount, postingHash: posting.transactionHash, swapHash: swap.transactionHash,
    request: packet.request, quotes: quotes.map(q => ({ ...q, digest: externalQuoteDigest(q, d) })),
    acceptedQuote: packet.award.quoteDigest, approvalHash: broadcasts[0].hash, settlement,
    transactionReceipt: await request("eth_getTransactionReceipt", [settlement.hash]),
    settlementBlockHash: (await client.getTransactionReceipt({ hash: settlement.hash })).blockHash };
  const evidence = JSON.stringify(report, null, 2);
  assert(!evidence.includes(packet.award.signature) && !evidence.includes(packet.award.awardSignature));
  await writeFile(output, evidence + "\n");
  console.log("Two independent solvers bid for", formatUnits(remaining, 18), "VDB. Winning wallet paid", formatUnits(BigInt(settlement.paidBuy), 18), "VDA. Report:", output);
}
try {
  await rehearse();
} catch (e) {
  console.error("Browser rehearsal stopped at", stage);
  if (activePage) console.error((await activePage.locator("body").innerText()).slice(-4200));
  throw e;
} finally {
  if (browser) await browser.close();
  if (!retainPreparedOrder) assert.equal(await request("evm_revert", [snapshot]), true, "Restore the rehearsal checkpoint");
}
