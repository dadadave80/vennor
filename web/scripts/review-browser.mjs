// Run against a disposable, seeded Anvil and a production build. The injected wallet is test-only.
import assert from "node:assert/strict";
import { encodeFunctionData, parseAbi, toFunctionSelector } from "viem";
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
const allWrites = [], checks = [], errors = [];
let currentPage;
async function mint(currency, receiver, amount) {
  const data = encodeFunctionData({
    abi: parseAbi(["function mint(address,uint256)"]),
    functionName: "mint",
    args: [receiver, amount],
  });
  await call("eth_sendTransaction", [{ from: accounts[0], to: currency, data }]);
}
try {
  await mint(manifest.currencies[0], accounts[0], 2n * 10n ** 18n);
  await mint(manifest.currencies[1], accounts[0], 4000n * 10n ** 6n);
  await mint(manifest.currencies[1], accounts[5], 4000n * 10n ** 6n);
  for (const width of [1440, 390]) {
    const writes = [];
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 } });
    currentPage = page;
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.exposeFunction("__localRpc", async (method, params) => {
      if (!/^(eth_|net_version$|web3_clientVersion$)/.test(method)) throw Error("Unexpected wallet method");
      const result = await call(method, params);
      if (method === "eth_sendTransaction") {
        writes.push({
          width, from: params[0].from,
          to: params[0].to,
          selector: params[0].data.slice(0, 10),
          hash: result,
        });
      }
      if (method === "eth_signTypedData_v4") writes.push({ width, from: params[0], method });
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
    const receiptPreview = page.getByRole("figure").filter({ hasText: "Vault A’s order" });
    assert.deepEqual(await receiptPreview.locator("dd").allTextContents(), ["≈ 0.24925 WETH", "≈ 0.75075 WETH"]);
    assert.equal(await receiptPreview.getByRole("link").getAttribute("href"), "/recordings/replay-benchmark");
    await page.getByText("See each vault’s outcome").click();
    await page.getByText("−43.52 USDC", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Follow one rebalance" }).click();
    await page.waitForURL(app + "/replay/flow");
    assert.equal(await page.getByRole("link", { name: /Open curator workspace/ }).getAttribute("href"), "/workspace?role=curator");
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
    const observer = page.getByRole("region", { name: "Onchain pair" });
    await observer.getByText(/Trading has not opened/).waitFor();
    assert.equal(await observer.getByRole("article").count(), 2);
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByText("Request cancelled.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByRole("button", { name: "Switch network" }).click();
    await page.getByText("Verified on wallet network", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "Your vault position" }).waitFor();
    await page.getByRole("button", { name: /Vault B/ }).click();
    await page.getByRole("button", { name: /Vault A/ }).click();
    await page.getByRole("button", { name: "Trader", exact: true }).click();
    await page.getByRole("heading", { name: "Trade with the pool" }).waitFor();
    await page.getByText(/public swap route uses the verified Unichain Sepolia router/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Confirm swap" }).count(), 0);
    await page.getByRole("button", { name: "Curator", exact: true }).click();
    await page.getByRole("heading", { name: "Manage the vault" }).waitFor();
    assert.equal(await page.getByRole("button", { name: /Approve opening/ }).count(), 0);
    await page.getByRole("button", { name: "Solver", exact: true }).click();
    await page.getByRole("heading", { name: "Solver desk" }).waitFor();
    await page.getByText(/No instructions for this solver/).waitFor();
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
      readOnlyPair: true,
      traderDeploymentGate: true,
      curatorAuthorizationGate: true,
      solverIsolated: true,
    });
    // Give both viewports the same open subscription window and wallet balances.
    const beforeViewport = await call("evm_snapshot");
    try {
      await page.getByLabel(/^Maximum /).fill("1");
      const lp = page.getByRole("region", { name: "Liquidity provider", exact: true });
      for (let i = 0; i < 2; i++) {
        const approve = lp.getByRole("button", { name: /^Approve / }).first();
        const name = (await approve.innerText()).replace(/^Approve /, "");
        await approve.click();
        await lp.getByRole("button", { name: name + " approved", exact: true }).waitFor();
      }
      await page.getByRole("button", { name: "Subscribe", exact: true }).click();
      await page.getByRole("button", { name: "Use all shares" }).click();
      await page.getByRole("button", { name: "Withdraw in kind", exact: true }).click();
      await lp.getByText("No shares held.", { exact: true }).waitFor();
      await call("evm_setNextBlockTimestamp", [Number(manifest.vaults[0].policy.depositClose) + 1]);
      await call("evm_mine");
      await page.evaluate((a) => window.testAccount(a), accounts[1]);
      await page.getByRole("button", { name: "Curator", exact: true }).click();
      await page.getByRole("button", { name: /^Approve opening for / }).click();
      await page.getByText(/^Confirmed in block/).waitFor();
      assert.equal(writes.at(-1).from.toLowerCase(), manifest.vaults[0].curator.toLowerCase());
      await page.evaluate((a) => window.testAccount(a), accounts[0]);
      await page.getByRole("button", { name: "Liquidity provider", exact: true }).click();
      await lp.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("button", { name: "Activate cohort" }).click();
      await lp.getByText(/^Active position\. Verified at block/).waitFor();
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
      await page.getByRole("button", { name: "Curator", exact: true }).click();
      const solverRecipient = page.getByLabel("Solver address or ENS name");
      await solverRecipient.fill("0x0");
      await page.getByText("Enter a valid nonzero Ethereum address or an ENS name.").waitFor();
      assert(await page.getByRole("button", { name: "Review solver instruction" }).isDisabled());
      await solverRecipient.fill(accounts[5]);
      await page.getByLabel("Routing preference").selectOption("independent");
      await page.getByRole("button", { name: "Review solver instruction", exact: true }).click();
      const signerDisclosure = page.getByText(/Anyone holding this signature can settle within the displayed limits/);
      await signerDisclosure.waitFor();
      assert.equal((await signerDisclosure.locator("code").innerText()).toLowerCase(), accounts[5].toLowerCase());
      await page.getByRole("button", { name: "Sign instruction" }).click();
      await page.getByRole("button", { name: "Submit to solver" }).click();
      await page.getByText(/Delivered to the solver/).waitFor();
      await page.evaluate((a) => window.testAccount(a), accounts[5]);
      await page.getByRole("button", { name: "Solver", exact: true }).click();
      await page.getByRole("checkbox").check();
      await page.getByRole("button", { name: "Review solver fill" }).click();
      await page.getByRole("button", { name: /Approve exact token1/ }).click();
      await page.getByRole("button", { name: "Simulate and execute independently" }).click();
      await page.getByText(/No instructions for this solver/).waitFor();
      const curator = accounts[1].toLowerCase(), solver = accounts[5].toLowerCase();
      assert(writes.some((w) => w.method === "eth_signTypedData_v4" && w.from.toLowerCase() === curator));
      assert.deepEqual(writes.filter(w => w.hash && w.from.toLowerCase() === curator).map(w => w.selector), [
        toFunctionSelector("approveOpen(uint48)"),
      ]);
      const settle = writes.find((w) =>
        w.to?.toLowerCase() === manifest.clearinghouse.toLowerCase() && w.from.toLowerCase() === solver
      );
      assert(settle);
      for (const w of writes.filter(w => w.hash)) {
        const receipt = await call("eth_getTransactionReceipt", [w.hash]);
        assert.equal(receipt.status, "0x1", w.hash);
        w.blockNumber = Number(BigInt(receipt.blockNumber));
      }
      checks.at(-1).minedWorkflow = [
        "two basket approvals",
        "subscription",
        "in-kind withdrawal",
        "opening consent by curator",
        "activation by liquidity provider",
        "curator signature",
        "solver approval",
        "standalone settlement",
      ];
      await page.getByRole("button", { name: "Liquidity provider", exact: true }).click();
      await page.getByText(/Your proportional entitlement|No shares held/).first().waitFor();
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        "Horizontal overflow at " + width,
      );
      await page.screenshot({ path: output + "." + width + ".png", fullPage: true });
      await page.close();
      allWrites.push(...writes);
    } finally {
      assert(await call("evm_revert", [beforeViewport]), "Could not restore the local viewport fixture");
    }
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
        writes: allWrites,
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
  assert(await call("evm_revert", [snapshot]), "Could not restore the original local fixture");
}
