// Requires a loopback Sepolia fork with the workspace pair activated and a web build configured for that fork.
import assert from "node:assert/strict";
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
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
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
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      await page.exposeFunction("forkRequest", async (method, params) => {
        assert.match(method, /^(eth_|net_version$|web3_clientVersion$)/);
        if (method === "eth_sendTransaction") assert.equal(params[0].from.toLowerCase(), account.toLowerCase());
        const result = await call(method, params).catch(error => { console.error(method, error.message); throw error; });
        if (method === "eth_sendTransaction") writes.push(result);
        return result;
      });
      await page.addInitScript(account => {
        let decline = true;
        const info = { uuid: "ece604d0-6960-42a1-8aa4-691bb7a4ce12", name: "Local visitor", rdns: "local.vennor.wallet",
          icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
        const provider = { on() {}, removeListener() {}, async request({ method, params = [] }) {
          if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
          if (method === "eth_sendTransaction" && decline) {
            decline = false; throw Object.assign(Error("User rejected the request."), { code: 4001 });
          }
          return window.forkRequest(method, params);
        } };
        const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } }));
        window.addEventListener("eip6963:requestProvider", announce); announce();
      }, account);
      await page.goto(app + "/workspace");
      await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
      const run = page.getByRole("button", { name: "Run rebalance", exact: true });
      await run.click();
      await page.getByText(/cancelled in your wallet|rejected the request/i).first().waitFor();
      assert.deepEqual(writes, []);
      await run.click();
      await page.getByRole("heading", { name: "Your rebalance receipt" }).waitFor({ timeout: 90_000 });
      assert.equal(writes.length, 1);
      const receipt = await call("eth_getTransactionReceipt", [writes[0]]);
      assert.equal(receipt.from.toLowerCase(), account.toLowerCase());
      assert.equal(receipt.status, "0x1");
      await page.reload();
      await page.getByText(writes[0], { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole("heading", { name: "Your rebalance receipt" }).waitFor();
      assert.equal(writes.length, 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      console.log(width, account, writes[0], "settled and restored after reload");
    } catch (error) {
      console.error((await page.locator("main").innerText()).slice(-1800)); throw error;
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
