// Requires a loopback Sepolia fork with the workspace pair activated and a web build configured for that fork.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPublicClient, http, parseAbi, parseEventLogs } from "viem";
const [app, rpc] = process.argv.slice(2);
for (const origin of [app, rpc]) assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
async function call(method, params = []) {
  const response = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const { result, error } = await response.json();
  if (error) throw Error(error.message);
  return result;
}
assert.match(await call("web3_clientVersion"), /anvil/i);
assert.equal(BigInt(await call("eth_chainId")), 1301n);
const accounts = await call("eth_accounts");
const fork = createPublicClient({ transport: http(rpc), pollingInterval: 250 });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function amounts(figure, vault, sent, received) {
  const rows = figure.getByRole("region", { name: vault, exact: true });
  await rows.locator("dd").first().getByText(/^VD[AB]$/).waitFor();
  assert.deepEqual(await rows.locator("dt").allTextContents(), [sent, received]);
  return rows.locator("dd").allTextContents();
}
async function checkPreviewOrder(figure, action) {
  const actionBox = await action.boundingBox();
  const amountsBottom = await figure.locator("dd").evaluateAll(values =>
    Math.max(...values.map(value => value.getBoundingClientRect().bottom)));
  assert(actionBox && amountsBottom <= actionBox.y, "Both vaults’ sends and receives must appear above the action");
}
async function capture(page, label) {
  if (process.env.VENNOR_SCREENSHOTS) await page.locator("main").screenshot({ path: join(process.env.VENNOR_SCREENSHOTS, label + ".png") });
}
try {
  const beforeHydration = await browser.newPage({ javaScriptEnabled: false });
  await beforeHydration.goto(app + "/workspace/run");
  // Before hydration Next can still hold the server-rendered button in a hidden stream segment.
  assert(await beforeHydration.locator("button").filter({ hasText: /^Connect to rebalance$/ }).isDisabled());
  await beforeHydration.close();
  for (const [index, width] of [1440, 390].entries()) {
    const account = accounts[6 + index];
    // Anvil mines on demand. The vault's one-second cooldown has elapsed by the next live block.
    await call("evm_increaseTime", [2]); await call("evm_mine");
    const writes = [];
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      await page.exposeFunction("forkRequest", async (method, params) => {
        assert.match(method, /^(eth_|net_version$|web3_clientVersion$)/);
        if (method === "eth_sendTransaction") {
          assert.equal(params[0].from.toLowerCase(), account.toLowerCase());
          if (index === 0) {
            // Another visitor settles while the first visitor's signing prompt is open.
            const other = await call(method, [{ from: accounts[8], to: params[0].to, data: params[0].data, gas: params[0].gas }]);
            assert.equal((await fork.waitForTransactionReceipt({ hash: other })).status, "success");
            await call("evm_increaseTime", [2]); await call("evm_mine");
          }
        }
        const result = await call(method, params).catch(error => { console.error(method, error.message); throw error; });
        if (method === "eth_sendTransaction") writes.push(result);
        return result;
      });
      await page.addInitScript(account => {
        let decline = true, selected = account;
        const listeners = new Map();
        window.selectReviewAccount = address => {
          selected = address;
          for (const listener of listeners.get("accountsChanged") ?? []) listener([address]);
        };
        const info = { uuid: "ece604d0-6960-42a1-8aa4-691bb7a4ce12", name: "Local visitor", rdns: "local.vennor.wallet",
          icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
        const provider = {
          on(event, listener) { listeners.set(event, [...(listeners.get(event) ?? []), listener]); },
          removeListener(event, listener) { listeners.set(event, (listeners.get(event) ?? []).filter(fn => fn !== listener)); },
          async request({ method, params = [] }) {
            if (method === "eth_accounts" || method === "eth_requestAccounts") return [selected];
            if (method === "wallet_requestPermissions") {
              return [{ parentCapability: "eth_accounts", caveats: [{ type: "restrictReturnedAccounts", value: [selected] }] }];
            }
            if (method === "eth_sendTransaction" && decline) {
              decline = false; throw Object.assign(Error("User rejected the request."), { code: 4001 });
            }
            return window.forkRequest(method, params);
          },
        };
        const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } }));
        window.addEventListener("eip6963:requestProvider", announce); announce();
      }, account);
      if (index === 0) await page.route("**/api/workspace-preview", route => route.fulfill({ status: 503 }), { times: 1 });
      await page.goto(app + "/workspace/run");
      const figure = page.getByRole("figure", { name: "Vault exchange" });
      await figure.getByText("Expected fills").waitFor();
      if (index === 0) {
        await figure.getByText("The live preview is unavailable.").waitFor();
        assert.equal(await figure.getByText(/0\.1 VD[AB]/).count(), 0);
        await page.getByRole("button", { name: "Retry preview" }).click();
      }
      const guestA = await amounts(figure, "Demo vault A", "Sends", "Receives");
      assert.deepEqual(await amounts(figure, "Demo vault B", "Sends", "Receives"), guestA.toReversed());
      await capture(page, "workspace-preview-" + width);
      const connect = page.getByRole("region", { name: "Rebalance order" }).getByRole("button", { name: "Connect to rebalance", exact: true });
      await checkPreviewOrder(figure, connect);
      await connect.click();
      await page.getByRole("dialog").getByRole("button", { name: /Local visitor/i }).click();
      const run = page.getByRole("button", { name: "Run rebalance", exact: true });
      await run.click();
      await page.getByText(/cancelled in your wallet|rejected the request/i).first().waitFor({ timeout: 120_000 });
      assert.deepEqual(writes, []);
      const expectedA = await amounts(figure, "Demo vault A", "Sends", "Receives");
      await checkPreviewOrder(figure, run);
      if (index === 1) {
        // Hold the actual block so the wallet and an optional browser RPC both see a pending transaction.
        const automine = await call("anvil_getAutomine");
        await call("evm_setAutomine", [false]);
        try {
          await run.click();
          await page.getByText("Transaction submitted. Waiting for the clearinghouse receipt.").waitFor();
          assert.equal(writes.length, 1);
          await page.evaluate(address => window.selectReviewAccount(address), accounts[9]);
          await run.waitFor();
          assert.equal(await page.getByRole("heading", { name: "Your rebalance receipt" }).count(), 0);
          assert.equal(await page.getByText(writes[0], { exact: true }).count(), 0);
          await call("evm_mine");
        } finally { await call("evm_setAutomine", [automine]); }
        await page.evaluate(address => window.selectReviewAccount(address), account);
      } else await run.click();
      await page.getByRole("heading", { name: "Your rebalance receipt" }).waitFor({ timeout: 90_000 });
      assert.equal(writes.length, 1);
      const receipt = await call("eth_getTransactionReceipt", [writes[0]]);
      assert.equal(receipt.from.toLowerCase(), account.toLowerCase());
      assert.equal(receipt.status, "0x1");
      const events = parseEventLogs({ abi: parseAbi(["event Rebalanced(address indexed caller,bytes32 indexed batchId,bool vaultASoldToken0)"]),
        logs: receipt.logs.filter(log => log.address.toLowerCase() === receipt.to.toLowerCase()) });
      assert.equal(events.length, 1);
      const actualA = events[0].args.vaultASoldToken0 ? ["0.1 VDB", "0.1 VDA"] : ["0.1 VDA", "0.1 VDB"];
      assert.deepEqual(actualA, index === 0 ? expectedA.toReversed() : expectedA);
      await figure.getByText("Confirmed fills").waitFor();
      if (index === 0) await figure.getByText(/direction changed after preview/).waitFor();
      assert.deepEqual(await amounts(figure, "Demo vault A", "Sent", "Received"), actualA);
      assert.deepEqual(await amounts(figure, "Demo vault B", "Sent", "Received"), actualA.toReversed());
      await capture(page, "workspace-settled-" + width);
      await page.reload();
      await page.getByText(writes[0], { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole("heading", { name: "Your rebalance receipt" }).waitFor();
      assert.deepEqual(await amounts(figure, "Demo vault A", "Sent", "Received"), actualA);
      await page.getByRole("button", { name: "Preview next rebalance" }).click();
      assert.deepEqual(await amounts(figure, "Demo vault A", "Sends", "Receives"), actualA.toReversed());
      assert.equal(writes.length, 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      console.log(width, account, writes[0], "settled and restored after reload");
    } catch (error) {
      console.error((await page.locator("main").innerText()).slice(-1800)); throw error;
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
