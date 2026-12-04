// Run against the disposable fork that script/rehearse_workspace_fork.py --keep-alive leaves running, and a production
// build started with that fork's VENNOR_READ_RPC_URL, VENNOR_WEB_DEPLOYMENT and VENNOR_COHORT_DEPLOYMENT.
// A fresh, unfunded Anvil account plays a first-time visitor through an injected test-only EIP-6963 wallet.
import assert from "node:assert/strict";
const [app, rpc, file, output] = process.argv.slice(2);
if (![app, rpc].every((u) => /^http:\/\/127\.0\.0\.1:\d+$/.test(u)) || !output) {
  throw Error("Provide loopback app and RPC URLs, the fork manifest and an output path.");
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const manifest = await Bun.file(file).json();
assert.equal(manifest.environment, "Disposable Anvil · Unichain Sepolia fork");
async function call(method, params = []) {
  const r = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const result = await r.json();
  if (result.error) throw Object.assign(Error(result.error.message), { code: result.error.code, data: result.error.data });
  return result.result;
}
assert.match(await call("web3_clientVersion"), /anvil/i);
assert.equal(BigInt(await call("eth_chainId")), 1301n);
const pair = await (await fetch(app + "/api/pair")).json();
assert(pair.publicNetwork === false && pair.tradingOpen && pair.hook.toLowerCase() === manifest.hook.toLowerCase(),
  "The app must serve this fork's trading pair with trading open.");
// The rehearsal funds the first four accounts; the visitor starts with gas ETH only.
const visitor = (await call("eth_accounts"))[6];
const snapshot = await call("evm_snapshot");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
const checks = [], errors = [], allWrites = [];
let currentPage;
try {
  for (const width of [1440, 390, 320]) {
    const writes = [];
    const beforeViewport = await call("evm_snapshot");
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 } });
    currentPage = page;
    page.setDefaultTimeout(30000);
    page.on("pageerror", (e) => errors.push(e.message));
    const fits = async () => assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      page.url() + " overflows at " + width,
    );
    await page.exposeFunction("__localRpc", async (method, params) => {
      if (!/^(eth_|net_version$|web3_clientVersion$|personal_sign$)/.test(method)) throw Error("Unexpected wallet method " + method);
      const result = await call(method, params);
      if (method === "eth_signTypedData_v4") writes.push({ width, from: params[0], method });
      if (method === "eth_sendTransaction") {
        writes.push({ width, from: params[0].from, to: params[0].to, selector: params[0].data?.slice(0, 10), hash: result });
      }
      return result;
    });
    await page.addInitScript(({ account: initial }) => {
      let account = initial;
      const listeners = new Map();
      const emit = (name, data) => (listeners.get(name) || []).forEach((listener) => listener(data));
      let chain = "0x1", decline = true;
      window.testChain = (c) => { chain = c; emit("chainChanged", c); };
      window.testAccount = (a) => { account = a; emit("accountsChanged", [a]); };
      const provider = {
        on: (s, f) => listeners.set(s, [...(listeners.get(s) || []), f]),
        removeListener: (s, f) => listeners.set(s, (listeners.get(s) || []).filter((x) => x !== f)),
        request: async ({ method, params = [] }) => {
          if (method === "eth_requestAccounts" && decline) {
            decline = false;
            throw Object.assign(Error("User rejected request"), { code: 4001 });
          }
          if (["eth_accounts", "eth_requestAccounts"].includes(method)) return decline ? [] : [account];
          if (method === "eth_chainId") return chain;
          if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") {
            throw Object.assign(Error("Unrecognized chain"), { code: 4902 });
          }
          if (method === "wallet_watchAsset") return true;
          return window.__localRpc(method, params);
        },
      };
      const info = Object.freeze({ uuid: "6f1b8a52-63c5-4c43-9b4e-2f0f0d6b1c11", name: "Fork test wallet", rdns: "local.vennor.review",
        icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'/%3E" });
      const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
      window.addEventListener("eip6963:requestProvider", announce);
      announce();
    }, { account: visitor });

    await page.goto(app + "/workspace?role=trader");
    const observer = page.getByRole("region", { name: "Onchain pair" });
    await observer.getByText(/Trading has opened/).waitFor();
    assert.equal(await observer.getByRole("article").count(), 2);
    await fits();
    const trader = page.getByRole("region", { name: "Trader" });
    const amountToSell = trader.getByRole("textbox", { name: "Amount to sell" });
    const tokenToSell = trader.getByRole("combobox", { name: "Token to sell" });
    assert.equal(await amountToSell.inputValue(), "", "A direct Trader visit waits for a sell amount");
    await page.goto(app + "/workspace?view=compare");
    await page.getByRole("link", { name: "Preview a live swap" }).click();
    assert.equal(await amountToSell.inputValue(), "1");
    await tokenToSell.selectOption("1");
    await amountToSell.fill("0.75");
    await trader.getByText(/This simulated swap returns/).waitFor();
    const connect = page.getByRole("button", { name: "Connect wallet", exact: true }).first();
    await connect.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /Fork test wallet/i }).click();
    await dialog.getByText(/declined|cancelled|rejected/i).first().waitFor();
    await dialog.getByRole("button", { name: /try again|retry/i }).click();
    await page.getByText("This deployment runs on a local fork. Select its loopback RPC in your wallet.").first().waitFor();
    await page.evaluate(() => window.testChain("0x515"));
    await page.getByRole("button", { name: /^Wallet account/i }).waitFor();
    await fits();

    // Trader: a first-time visitor draws test tokens, then swaps through Permit2 and the Universal Router.
    await trader.getByRole("heading", { name: "Trade with the pool" }).waitFor();
    assert.equal(await tokenToSell.inputValue(), "1");
    assert.equal(await amountToSell.inputValue(), "0.75");
    assert.equal(writes.length, 0, "Connecting and previewing never submits a transaction");
    await trader.getByRole("button", { name: "Get test tokens", exact: true }).click();
    await trader.getByText("Test tokens received.").waitFor();
    await trader.getByRole("heading", { name: "Swap review" }).waitFor();
    await tokenToSell.selectOption("0");
    await trader.getByText("Balance 5 VDB").waitFor();
    await amountToSell.fill("1");
    await trader.getByRole("button", { name: "Get swap quote", exact: true }).click();
    await trader.getByRole("heading", { name: "Swap review" }).waitFor();
    await trader.getByRole("button", { name: /Approve VDB for Permit2$/ }).click();
    await trader.getByText("Approval confirmed. Your wallet allowance has been refreshed.").waitFor();
    await trader.getByRole("button", { name: /Authorize router for this amount$/ }).click();
    await trader.getByText("Approval confirmed. Your wallet allowance has been refreshed.").waitFor();
    await trader.getByRole("button", { name: /Confirm swap$/ }).click();
    await trader.getByText("Swap confirmed.").waitFor();
    await trader.getByText("You received", { exact: true }).waitFor();
    await trader.getByText("Balance 4 VDB").waitFor();
    await fits();

    // Liquidity provider: subscribe to the open cohort with a one-VDB basket, then withdraw it in kind.
    await page.getByRole("navigation", { name: "Vault journeys" }).getByRole("tab", { name: "Liquidity provider", exact: true }).click();
    await page.getByRole("button", { name: "Open cohort", exact: true }).click();
    const lp = page.getByRole("region", { name: "Liquidity provider", exact: true });
    await lp.getByText(/^Open for subscription\./).waitFor();
    await lp.getByRole("textbox", { name: "Basket size (VDB)" }).fill("1");
    for (const token of ["VDB", "VDA"]) {
      await lp.getByRole("button", { name: "Approve " + token, exact: true }).click();
      await lp.getByRole("button", { name: token + " approved", exact: true }).waitFor();
    }
    await lp.getByRole("button", { name: "Subscribe", exact: true }).click();
    await lp.getByText("Subscribed. Your shares are updated.").waitFor();
    const shares = lp.getByRole("textbox", { name: "Shares to redeem", exact: true });
    const withdraw = lp.getByRole("button", { name: "Withdraw in kind", exact: true });
    await lp.getByText("Enter a share amount to preview your withdrawal.").waitFor();
    await page.getByRole("button", { name: "Review withdrawal", exact: true }).click();
    assert(await shares.evaluate(input => document.activeElement === input));
    assert.equal(await shares.getAttribute("placeholder"), "0.25");
    assert(await withdraw.isDisabled());
    await shares.fill("1000000000000");
    await lp.getByText("Share amount exceeds your balance.").waitFor();
    assert(await withdraw.isDisabled());
    await lp.getByRole("button", { name: "Use all shares", exact: true }).click();
    await lp.getByText(/^Expected and minimum received/).waitFor();
    await withdraw.click();
    await lp.getByText("Withdrawal complete.").waitFor();
    await lp.getByText("No shares held.", { exact: true }).waitFor();
    await fits();

    // Roles this account does not hold stay read-only, with the reason shown.
    const tabs = page.getByRole("navigation", { name: "Vault journeys" });
    await tabs.getByRole("tab", { name: "Curator", exact: true }).click();
    await page.getByRole("region", { name: "Curator" }).getByRole("heading", { name: "Manage the vault" }).waitFor();
    await page.getByRole("region", { name: "Curator" }).getByText(/Below is a read-only preview\./).first().waitFor();
    assert.equal(await page.getByRole("button", { name: /^(Sign|Post|Approve opening)/ }).count(), 0);
    await tabs.getByRole("tab", { name: "Solver", exact: true }).click();
    await page.getByRole("heading", { name: "Open requests" }).waitFor();
    await tabs.getByRole("tab", { name: "Activity", exact: true }).click();
    await page.getByRole("heading", { name: "Onchain activity" }).waitFor();
    await fits();

    // Curator: the vault's curator signs and posts a resting order for public swaps, then closes it.
    const curatorAccount = manifest.vaults[0].curator;
    await page.evaluate((a) => window.testAccount(a), curatorAccount);
    await tabs.getByRole("tab", { name: "Curator", exact: true }).click();
    const curator = page.getByRole("region", { name: "Curator" });
    await curator.getByText("Trading is open. The vault has no resting order.").waitFor();
    await curator.getByRole("button", { name: "Review order for public swaps", exact: true }).click();
    await curator.getByRole("heading", { name: "Public swap order" }).waitFor();
    await curator.getByRole("button", { name: "Sign and post order", exact: true }).click();
    await curator.getByText(/^Posted [\d.]+ VDB\. 0 sold so far\./).waitFor();
    await page.getByRole("region", { name: "Onchain pair" }).getByText("Rebalance order resting").first().waitFor();
    await curator.getByRole("button", { name: "Close resting order", exact: true }).click();
    await curator.getByText("Trading is open. The vault has no resting order.").waitFor();
    await fits();
    await page.evaluate((a) => window.testAccount(a), visitor);

    const transactions = page.getByRole("region", { name: "Your transactions" });
    const visitorWrites = writes.filter((w) => w.hash && w.from.toLowerCase() === visitor.toLowerCase());
    assert.equal(visitorWrites.length, 8, "Expected a drip, two swap approvals, the swap, two basket approvals, a subscription and a withdrawal");
    const curatorWrites = writes.filter((w) => w.from.toLowerCase() === curatorAccount.toLowerCase());
    assert.deepEqual(curatorWrites.map((w) => w.method ?? "transaction"), ["eth_signTypedData_v4", "transaction", "transaction"],
      "Expected one signed order, its posting and its closure");
    // The faucet reports its drip in place; every other visitor transaction is listed once mined.
    await page.getByRole("button", { name: /^Wallet account/i }).waitFor();
    // Rows list this account's transactions on the pair in view: the swap's two approvals and the swap.
    await transactions.getByText(/ · Mined$/).nth(2).waitFor();
    for (const w of writes.filter((w) => w.hash)) assert.equal((await call("eth_getTransactionReceipt", [w.hash])).status, "0x1", w.hash);
    await page.screenshot({ path: output + "." + width + ".png", fullPage: true });
    checks.push({ width, connectRejected: true, localForkNetwork: true, faucetDrip: true, swap: true,
      cohortSubscription: true, inKindWithdrawal: true, curatorReadOnly: true, solverDesk: true, activity: true,
      curatorPostedAndClosedOrder: true });
    await page.close();
    allWrites.push(...writes);
    assert(await call("evm_revert", [beforeViewport]), "Could not restore the viewport fixture");
  }
  assert.deepEqual(errors, []);
  await Bun.write(output, JSON.stringify({ chainId: 1301, environment: manifest.environment, browser: browser.version(), checks, writes: allWrites }, null, 2) + "\n");
  console.log("Fork wallet journeys passed at", checks.map((c) => c.width).join(", "));
} catch (e) {
  if (currentPage && !currentPage.isClosed()) console.error((await currentPage.locator("body").innerText()).slice(0, 3000));
  if (errors.length) console.error("Page errors:", errors);
  throw e;
} finally {
  await browser.close();
  assert(await call("evm_revert", [snapshot]), "Could not restore the original fork state");
}
