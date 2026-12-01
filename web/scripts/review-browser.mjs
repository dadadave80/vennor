// Run against a disposable, seeded Anvil and a production build. The injected wallet is test-only.
import assert from "node:assert/strict";
import { encodeFunctionData, parseAbi } from "viem";
const [app, rpc, file, output] = process.argv.slice(2);
if (![app, rpc].every((u) => /^http:\/\/127\.0\.0\.1:\d+$/.test(u)) || !output) {
  throw Error("Provide loopback app and RPC URLs, manifest and output path.");
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const manifest = await Bun.file(file).json();
async function call(method, params = []) {
  const r = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const result = await r.json();
  if (result.error) throw Error(result.error.message);
  return result.result;
}
assert.match(await call("web3_clientVersion"), /anvil/i);
assert.equal(BigInt(await call("eth_chainId")), 31337n);
const accounts = await call("eth_accounts");
const snapshot = await call("evm_snapshot");
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const writes = [], checks = [], errors = [];
let currentPage;
async function mint(currency, receiver, amount) {
  const data = encodeFunctionData({
    abi: parseAbi(["function mint(address,uint256)"]),
    functionName: "mint",
    args: [receiver, amount],
  });
  await call("eth_sendTransaction", [{ from: accounts[0], to: currency, data }]);
}
async function until(page, fn) {
  await page.waitForFunction(fn, undefined, { timeout: 20000 });
}
try {
  await mint(manifest.currencies[0], accounts[0], 2n * 10n ** 18n);
  await mint(manifest.currencies[1], accounts[0], 4000n * 10n ** 6n);
  await mint(manifest.currencies[1], accounts[5], 4000n * 10n ** 6n);
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 } });
    currentPage = page;
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.exposeFunction("__localRpc", async (method, params) => {
      if (!/^(eth_|net_version$|web3_clientVersion$)/.test(method)) throw Error("Unexpected wallet method");
      const result = await call(method, params);
      if (method === "eth_sendTransaction") {
        writes.push({
          from: params[0].from,
          to: params[0].to,
          selector: params[0].data.slice(0, 10),
          hash: result,
        });
      }
      if (method === "eth_signTypedData_v4") writes.push({ from: params[0], method });
      return result;
    });
    await page.addInitScript(({ accounts }) => {
      const listeners = new Map();
      const emit = (name, data) => {
        for (const listener of listeners.get(name) || []) listener(data);
      };
      let account = accounts[0], chain = "0x1", decline = true;
      window.testAccount = (a) => {
        account = a;
        emit("accountsChanged", [a]);
      };
      window.ethereum = {
        on: (s, f) => listeners.set(s, [...(listeners.get(s) || []), f]),
        removeListener: (s, f) => listeners.set(s, (listeners.get(s) || []).filter((x) => x !== f)),
        request: async ({ method, params = [] }) => {
          if (method === "eth_requestAccounts" && decline) {
            decline = false;
            throw Object.assign(Error("User rejected request"), { code: 4001 });
          }
          if (["eth_accounts", "eth_requestAccounts"].includes(method)) return [account];
          if (method === "eth_chainId") return chain;
          if (method === "wallet_switchEthereumChain") {
            chain = params[0].chainId;
            emit("chainChanged", chain);
            return null;
          }
          return window.__localRpc(method, params);
        },
      };
    }, { accounts });
    await page.goto(app);
    await page.getByRole("heading", { name: "Vennor", exact: true }).waitFor();
    assert(await page.getByRole("img", { name: /Folded cobalt fins/ }).isVisible());
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("link", { name: "See how the vaults work", exact: true }).press("Enter");
    await page.waitForURL(app + "/#how-it-works");
    const receiptPreview = page.getByRole("figure", { name: /Recorded rebalance/ });
    assert.deepEqual(await receiptPreview.locator("dd").allTextContents(), ["0.8 WETH", "0.2 WETH"]);
    assert.equal(await receiptPreview.getByRole("link").getAttribute("href"), "/recordings/index-rehearsal");
    await page.getByText("See each vault’s outcome").click();
    await page.getByText("−43.52 USDC", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Replay a rebalance" }).click();
    await page.waitForURL(app + "/replay");
    await page.getByRole("link", { name: "Evidence console", exact: true }).click();
    await page.waitForURL(app + "/evidence");
    assert.equal(await page.getByRole("link", { name: "Vennor home" }).getAttribute("href"), "/");
    await page.getByRole("heading", { name: "Recorded execution", exact: true }).waitFor();
    if (width === 390) {
      await page.setViewportSize({ width: 320, height: 568 });
      await page.getByRole("region", { name: "Recorded vault balances and costs" }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize({ width, height: 844 });
    }
    await page.getByRole("combobox", { name: "Recorded transaction" }).selectOption("exit");
    await page.getByText(/This withdrawal followed management/).waitFor();
    await page.getByRole("combobox", { name: "Recorded transaction" }).selectOption("single");
    const recording = await page.request.get(app + "/recordings/index-rehearsal");
    assert.equal((await recording.json()).single.kind, "single");
    await page.getByRole("button", { name: "Comparison", exact: true }).click();
    await page.getByText("88.9%", { exact: true }).waitFor();
    await page.getByLabel("Crossing enabled", { exact: true }).selectOption("same-direction-enabled");
    await page.getByLabel("Crossing disabled", { exact: true }).selectOption("crossing-disabled");
    await page.getByText("These runs aren’t comparable under this method.").waitFor();
    await page.getByRole("button", { name: "Independent execution", exact: true }).click();
    await page.getByText("Incomplete comparison · net gain —").waitFor();
    await page.getByRole("button", { name: "Transition", exact: true }).click();
    await page.getByRole("link", { name: /Vault workspace/ }).click();
    assert.equal(await page.getByRole("link", { name: "Evidence console" }).getAttribute("href"), "/evidence");
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByText("Request cancelled.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByRole("button", { name: "Switch network" }).click();
    await page.getByText("Verified on wallet network", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "Your vault position" }).waitFor();
    await page.getByRole("button", { name: /Vault B/ }).click();
    await page.getByRole("button", { name: /Vault A/ }).click();
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await page.getByText(/Indexed through block/).waitFor();
    await page.getByRole("button", { name: "Liquidity provider", exact: true }).click();
    checks.push({
      width,
      recordedExplorer: [
        "receipts",
        "same-block exit",
        "controlled comparison",
        "incompatible objectives",
        "incomplete independent comparison",
      ],
      accountRejected: true,
      networkSwitch: true,
      verifiedDeployment: true,
      vaultSelection: true,
      indexedActivity: true,
    });
    if (width === 1440) {
      await page.getByLabel(/^Maximum /).fill("1");
      for (const name of [/^Approve /, /^Approve /]) {
        await page.getByRole("button", { name }).first().click();
        await until(page, () => !document.querySelector("fieldset:disabled"));
      }
      await page.getByRole("button", { name: "Subscribe", exact: true }).click();
      await page.getByRole("button", { name: "Use all shares" }).click();
      await page.getByRole("button", { name: "Withdraw in kind", exact: true }).click();
      await until(
        page,
        () => document.body.innerText.includes("Mined") && !document.querySelector("fieldset:disabled"),
      );
      await call("evm_setNextBlockTimestamp", [Number(manifest.vaults[0].policy.depositClose) + 1]);
      await call("evm_mine");
      await page.evaluate((a) => window.testAccount(a), accounts[1]);
      await page.getByRole("button", { name: "Curator & solver", exact: true }).click();
      await page.getByRole("button", { name: "Approve opening for one hour" }).click();
      await page.getByText(/^Confirmed in block/).waitFor();
      assert.equal(writes.at(-1).from.toLowerCase(), manifest.vaults[0].curator.toLowerCase());
      await page.evaluate((a) => window.testAccount(a), accounts[0]);
      await page.getByRole("button", { name: "Liquidity provider", exact: true }).click();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("button", { name: "Activate cohort" }).click();
      await until(
        page,
        () =>
          !document.querySelector("fieldset:disabled") &&
          !document.body.innerText.includes("Activate cohort"),
      );
      assert.equal(
        writes.filter((w) => w.hash).length,
        6,
        "Expected two approvals, subscription, withdrawal, opening consent and activation",
      );
      const activated = await call("eth_getTransactionReceipt", [writes.at(-1).hash]);
      assert.equal(activated.status, "0x1");
      const activeBlock = await call("eth_getBlockByNumber", [activated.blockNumber, false]);
      await call("evm_setNextBlockTimestamp", [Number(BigInt(activeBlock.timestamp)) + 65]);
      await call("evm_mine");
      await page.evaluate((a) => window.testAccount(a), accounts[1]);
      await page.getByRole("button", { name: "Curator & solver", exact: true }).click();
      await page.getByLabel(/Execution provider’s solver address/).fill(accounts[5]);
      await page.getByLabel("Routing preference").selectOption("independent");
      await page.getByRole("button", { name: "Review update", exact: true }).click();
      await page.getByText(
        "This instruction may execute independently or with another vault, within the limits shown.",
        { exact: true },
      ).waitFor();
      await page.getByRole("button", { name: "Sign instruction" }).click();
      await page.getByRole("button", { name: "Submit to solver" }).click();
      await page.getByText(/Delivered to the solver/).waitFor();
      await page.evaluate((a) => window.testAccount(a), accounts[5]);
      await page.getByRole("button", { name: "Act as funded solver" }).click();
      await page.getByRole("checkbox").check();
      await page.getByRole("button", { name: "Review solver fill" }).click();
      await page.getByRole("button", { name: /Approve exact token1/ }).click();
      await page.getByRole("button", { name: "Simulate and execute independently" }).click();
      await page.getByText(/No instructions for this solver/).waitFor();
      const curator = accounts[1].toLowerCase(), solver = accounts[5].toLowerCase();
      assert(writes.some((w) => w.method === "eth_signTypedData_v4" && w.from.toLowerCase() === curator));
      assert(!writes.some((w) => w.hash && w.from.toLowerCase() === curator));
      const settle = writes.find((w) =>
        w.to?.toLowerCase() === manifest.clearinghouse.toLowerCase() && w.from.toLowerCase() === solver
      );
      assert(settle);
      assert.equal((await call("eth_getTransactionReceipt", [settle.hash])).status, "0x1");
      checks.at(-1).minedWorkflow = [
        "two basket approvals",
        "subscription",
        "in-kind withdrawal",
        "activation",
        "curator signature",
        "solver approval",
        "standalone settlement",
      ];
    }
    await page.getByRole("button", { name: "Liquidity provider", exact: true }).click();
    await page.getByText(/Your proportional entitlement|No shares held/).first().waitFor();
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "Horizontal overflow at " + width,
    );
    await page.screenshot({ path: output + "." + width + ".png", fullPage: true });
    await page.close();
  }
  assert.deepEqual(errors, []);
  await Bun.write(
    output,
    JSON.stringify(
      {
        sourceRevision: manifest.sourceRevision,
        sourceDirty: manifest.sourceDirty,
        chainId: 31337,
        environment: "local Anvil and headless Chromium with isolated test wallet",
        browser: browser.version(),
        checks,
        writes,
      },
      null,
      2,
    ) + "\n",
  );
} catch (e) {
  if (currentPage && !currentPage.isClosed()) {
    console.error((await currentPage.locator("body").innerText()).slice(0, 2000));
  }
  throw e;
} finally {
  await browser.close();
  await call("evm_revert", [snapshot]);
}
