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
async function capture(page, label) {
  if (process.env.VENNOR_SCREENSHOTS) await page.locator("main").screenshot({ path: join(process.env.VENNOR_SCREENSHOTS, label + ".png") });
}
try {
  const beforeHydration = await browser.newPage({ javaScriptEnabled: false });
  await beforeHydration.goto(app + "/workspace");
  assert(await beforeHydration.getByRole("button", { name: "Connect wallet", exact: true }).isDisabled());
  await beforeHydration.close();
  for (const [index, width] of [1440, 390].entries()) {
    const account = accounts[6 + index];
    // Anvil mines on demand. The vault's one-second cooldown has elapsed by the next live block.
    await call("evm_increaseTime", [2]); await call("evm_mine");
    const writes = [];
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: index === 1,
      reducedMotion: index === 1 ? "reduce" : "no-preference" });
    const estimate = Promise.withResolvers(), signature = Promise.withResolvers(), confirmation = Promise.withResolvers();
    try {
      await page.exposeFunction("forkRequest", async (method, params) => {
        assert.match(method, /^(eth_|net_version$|web3_clientVersion$)/);
        if (method === "eth_estimateGas") await estimate.promise;
        if (method === "eth_getTransactionReceipt" && writes.length === 1) await confirmation.promise;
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
      await page.exposeFunction("allowRejection", () => signature.promise);
      await page.addInitScript(account => {
        let decline = true;
        const info = { uuid: "ece604d0-6960-42a1-8aa4-691bb7a4ce12", name: "Local visitor", rdns: "local.vennor.wallet",
          icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
        const provider = { on() {}, removeListener() {}, async request({ method, params = [] }) {
          if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
          if (method === "eth_sendTransaction" && decline) {
            await window.allowRejection();
            decline = false; throw Object.assign(Error("User rejected the request."), { code: 4001 });
          }
          return window.forkRequest(method, params);
        } };
        const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } }));
        window.addEventListener("eip6963:requestProvider", announce); announce();
      }, account);
      if (index === 0) await page.route("**/api/workspace-preview", route => route.fulfill({ status: 503 }), { times: 1 });
      await page.goto(app + "/workspace");
      const figure = page.getByRole("figure", { name: "Vault exchange" });
      await figure.getByText("Expected fills").waitFor();
      if (index === 0) {
        await figure.getByText("The live preview is unavailable.").waitFor();
        assert.equal(await figure.getByText(/0\.1 VD[AB]/).count(), 0);
        await page.getByRole("button", { name: "Retry preview" }).click();
      }
      const guestA = await amounts(figure, "Vault A", "Sends", "Receives");
      assert.deepEqual(await amounts(figure, "Vault B", "Sends", "Receives"), guestA.toReversed());
      const trace = figure.getByRole("button", { name: "Trace transfer from Vault B to Vault A" });
      if (index === 0) {
        await trace.hover();
        assert.equal(await figure.getAttribute("data-trace"), "B");
        await page.mouse.move(0, 0);
        await trace.focus();
        await trace.press("Space");
      } else await trace.tap();
      assert.equal(await trace.getAttribute("aria-pressed"), "true");
      assert.deepEqual(await figure.locator("dl [data-traced=true] dt").allTextContents(), ["Receives", "Sends"]);
      if (index === 1) assert.equal(await trace.locator("use").first().evaluate(n => getComputedStyle(n).transitionDuration), "0s");
      if (index === 0) await trace.press("Escape"); else await trace.tap();
      assert.equal(await trace.getAttribute("aria-pressed"), "false");
      assert.equal(await figure.locator("dl [data-traced=true]").count(), 0);
      await capture(page, "workspace-preview-" + width);
      await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
      const run = page.getByRole("button", { name: "Run rebalance", exact: true });
      await run.click();
      const checking = page.getByRole("button", { name: "Checking vaults…" });
      await checking.waitFor(); assert(await checking.isDisabled()); estimate.resolve();
      const signing = page.getByRole("button", { name: "Confirm in your wallet…" });
      await signing.waitFor(); assert(await signing.isDisabled()); signature.resolve();
      await page.getByText(/cancelled in your wallet|rejected the request/i).first().waitFor();
      assert.deepEqual(writes, []);
      const expectedA = await amounts(figure, "Vault A", "Sends", "Receives");
      await run.click();
      await figure.getByText("Awaiting receipt").waitFor();
      assert.equal(await figure.getAttribute("data-fresh-fill"), "false");
      confirmation.resolve();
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
      assert.equal(await figure.getAttribute("data-fresh-fill"), "true");
      const movingTransfers = () => figure.locator("i > b").evaluateAll(nodes => nodes.filter(node => getComputedStyle(node).animationName !== "none").length);
      assert.equal(await movingTransfers(), index === 0 ? 2 : 0);
      await page.getByRole("link", { name: "View receipt", exact: true }).click();
      assert(await page.getByRole("heading", { name: "Your rebalance receipt" }).evaluate(n => n === document.activeElement));
      if (index === 0) await figure.getByText(/direction changed after preview/).waitFor();
      assert.deepEqual(await amounts(figure, "Vault A", "Sent", "Received"), actualA);
      assert.deepEqual(await amounts(figure, "Vault B", "Sent", "Received"), actualA.toReversed());
      await capture(page, "workspace-settled-" + width);
      await page.reload();
      await page.getByText(writes[0], { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole("heading", { name: "Your rebalance receipt" }).waitFor();
      assert.equal(await figure.getAttribute("data-fresh-fill"), "false");
      assert.equal(await movingTransfers(), 0);
      assert.deepEqual(await amounts(figure, "Vault A", "Sent", "Received"), actualA);
      await page.getByRole("button", { name: "Preview next rebalance" }).click();
      assert(await figure.evaluate(n => n === document.activeElement));
      assert.deepEqual(await amounts(figure, "Vault A", "Sends", "Receives"), actualA.toReversed());
      assert.equal(writes.length, 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      console.log(width, account, writes[0], "settled and restored after reload");
    } catch (error) {
      console.error((await page.locator("main").innerText()).slice(-1800)); throw error;
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
