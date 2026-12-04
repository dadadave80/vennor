// The browser wallet exposes read-only RPC methods.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";

const [app, mode = "--live"] = process.argv.slice(2);
assert(["--states", "--live"].includes(mode));
assert.match(app ?? "", /^(?:http:\/\/127\.0\.0\.1:\d+|https:\/\/usevennor\.vercel\.app)$/);
if (mode === "--states") assert(app.startsWith("http://127.0.0.1:"));
const expectedSource = process.env.VENNOR_EXPECTED_HISTORY_SOURCE || "blockscout";
assert(["blockscout", "subgraph"].includes(expectedSource));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const fixture = JSON.parse(await readFile(new URL("../tests/fixtures/workspace-run.json", import.meta.url), "utf8"));
const { from: caller, transactionHash: hash } = fixture.receipt;
const readMethods = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getCode",
  "eth_call", "eth_getBalance", "eth_getTransactionReceipt", "eth_blockNumber"]);
const rpc = createPublicClient({ transport: http(process.env.VENNOR_READ_RPC_URL || "https://sepolia.unichain.org", {
  batch: { wait: 10, batchSize: 16 }, timeout: 15000, retryCount: 1,
}) });
function read(method, params) {
  assert(readMethods.has(method), "Unexpected wallet request " + method);
  return rpc.request({ method, params });
}

const storageKey = ["vennor-workspace-run", 1301, fixture.receipt.to, caller].join("/").toLowerCase();

async function installWallet(page, pendingHash) {
  const unexpected = [];
  await page.exposeFunction("readRpc", (method, params) => {
    if (pendingHash && ["eth_getTransactionByHash", "eth_getTransactionReceipt"].includes(method) && params[0] === pendingHash) return null;
    if (!readMethods.has(method)) unexpected.push(method);
    return read(method, params);
  });
  await page.addInitScript(({ caller, pendingHash, storageKey }) => {
    let account = caller;
    if (pendingHash) localStorage.setItem(storageKey, pendingHash);
    const listeners = new Map();
    window.switchTestAccount = next => {
      account = next;
      for (const handler of listeners.get("accountsChanged") ?? []) handler([account]);
    };
    const provider = {
      on: (e, f) => listeners.set(e, [...listeners.get(e) ?? [], f]),
      removeListener: (e, f) => listeners.set(e, (listeners.get(e) ?? []).filter(item => item !== f)),
      async request({ method, params = [] }) {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
        if (method === "wallet_requestPermissions") {
          return [{ parentCapability: "eth_accounts", caveats: [{ type: "restrictReturnedAccounts", value: [account] }] }];
        }
        return window.readRpc(method, params);
      },
    };
    const info = { uuid: "047cf045-a875-4702-a90f-8355659198c0", name: "History reader", rdns: "local.vennor.history",
      icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  }, { caller, pendingHash, storageKey });
  return () => assert.deepEqual(unexpected, []);
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  if (mode === "--states") await reviewStates(browser);
  else {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(60000);
    const assertReadOnly = await installWallet(page);
    try {
      await page.goto(app + "/workspace/run");
      const history = page.getByRole("region", { name: "Rebalance history" });
      const connect = page.getByRole("button", { name: "Connect to rebalance", exact: true });
      const box = await connect.boundingBox();
      assert(box && box.y + box.height <= 844, "Mobile Connect wallet must be visible before scrolling");
      const retry = page.getByRole("button", { name: "Retry verification", exact: true });
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url().includes("/api/workspace-runs?"), { timeout: 120000 }),
        (async () => {
          await connect.click();
          await page.getByRole("dialog").getByRole("button", { name: /History reader/i }).click();
          await history.or(retry).first().waitFor();
          if (await retry.isVisible()) await retry.click();
        })(),
      ]);
      assert.equal(response.status(), 200, "Live workspace history request failed");
      const data = await response.json();
      assert.equal(data.index.source, expectedSource);
      const matched = data.rows.find(r => r.transactionHash === hash);
      assert.equal(matched?.logIndex, "27");
      if (expectedSource === "subgraph") {
        assert(BigInt(data.index.indexedBlock) >= BigInt(matched.blockNumber));
        await history.getByText("Indexed through block " + BigInt(data.index.indexedBlock).toLocaleString("en-US"), { exact: false }).waitFor();
      }
      const run = page.getByRole("button", { name: "Run rebalance", exact: true });
      await run.waitFor();
      const item = history.getByRole("listitem").filter({ has: page.locator('a[href$="' + hash + '"]') });
      const view = item.getByRole("button", { name: /view fills/i });
      await view.focus();
      await page.keyboard.press("Enter");
      const diagram = item.getByRole("figure", { name: "Vault exchange" });
      for (const [vault, tokens] of [["A", ["VDB", "VDA"]], ["B", ["VDA", "VDB"]]]) {
        const leg = diagram.getByRole("region", { name: "Demo vault " + vault, exact: true });
        await leg.getByText("Received", { exact: true }).waitFor();
        assert.deepEqual(await leg.locator("dd").allTextContents(), tokens.map(t => "0.1 " + t));
      }
      assert.equal(await page.getByRole("region", { name: "Your transaction", exact: true }).count(), 0);
      assert(await page.evaluate(() => !Object.keys(localStorage).some(k => k.startsWith("vennor-workspace-run/"))));
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await checkLayout(page, diagram);
      }
      assertReadOnly();
      console.log(hash, "selected from the live API and both receipt-derived transfers verified");
    } catch (error) {
      console.error((await page.locator("main").innerText()).slice(-2200));
      throw error;
    } finally { await page.close(); }
  }
} finally { await browser.close(); }

async function reviewStates(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(60000);
  const pending = "0x" + "11".repeat(32);
  const otherCaller = "0x" + "22".repeat(20);
  const assertReadOnly = await installWallet(page, pending);
  const log = fixture.positive.result[0];
  const block = BigInt(log.blockNumber);
  const current = {
    id: hash + "1b000000", caller, transactionHash: hash, blockNumber: String(block), blockHash: fixture.block.hash,
    batchId: log.topics[2], logIndex: "27", position: String((block << 32n) + 27n), timestamp: String(BigInt(log.timeStamp)),
  };
  const older = { ...current, id: "older", transactionHash: "0x" + "33".repeat(32), blockNumber: String(block - 1n),
    position: String(BigInt(current.position) - 2n ** 32n) };
  const index = { source: "blockscout", deployment: null, state: "ready", indexedBlock: null, coveredFrom: "69472419", coveredThrough: String(block) };
  const answer = (rows, nextCursor = null, metadata = {}) => ({ rows, nextCursor, index: { ...index, ...metadata } });
  let reply;
  const requested = [];
  await page.route("**/api/workspace-runs?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    requested.push({ caller: params.get("caller").toLowerCase(), cursor: params.get("cursor") });
    await reply(route, params);
  });
  try {
    await page.goto(app + "/workspace/run");
    const history = page.getByRole("region", { name: "Rebalance history" });
    const connect = page.getByRole("button", { name: "Connect to rebalance", exact: true });
    assert.equal(await history.count(), 0);
    const pendingResponse = Promise.withResolvers();
    reply = async route => { await pendingResponse.promise; await route.fulfill({ json: answer([]) }); };
    await connect.click();
    await page.getByRole("dialog").getByRole("button", { name: /History reader/i }).click();
    await history.getByText("Reading rebalance history…").waitFor();
    await page.getByRole("button", { name: "Waiting for confirmation…" }).waitFor();
    pendingResponse.resolve();
    await history.getByText("No matching rebalances in the returned history.").waitFor();

    const refresh = history.getByRole("button", { name: "Refresh", exact: true });
    const more = history.getByRole("button", { name: "Load more" });
    const rows = history.getByRole("listitem");
    reply = (route, params) => route.fulfill({ json: params.has("cursor") ? answer([older]) :
      answer([current], current.position, { state: "partial" }) });
    await refresh.click();
    await history.getByText(/Partial history/).waitFor();
    await more.click();
    await rows.nth(1).waitFor();
    assert.equal(requested.at(-1).cursor, current.position);
    await rows.first().getByRole("button", { name: "View fills" }).click();
    await history.getByText("Confirmed fills").waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), pending);
    await page.getByRole("region", { name: "Your transaction" }).getByText(pending, { exact: true }).waitFor();

    reply = route => route.fulfill({ status: 503 });
    await refresh.click();
    await history.getByText(/History is unavailable/).waitFor();
    await history.getByText("Confirmed fills").waitFor();

    reply = route => route.fulfill({ json: answer([current], current.position) });
    await refresh.click();
    await more.waitFor();
    await rows.first().getByRole("button", { name: "View fills" }).click();
    await history.getByText("Confirmed fills").waitFor();
    const moved = { ...current, blockNumber: older.blockNumber, position: older.position, blockHash: "0x" + "44".repeat(32) };
    reply = (route, params) => route.fulfill({ json: params.has("cursor") ? answer([moved]) : answer([moved], moved.position) });
    await more.click();
    await rows.first().getByText("Block 69,473,991", { exact: true }).waitFor();
    assert.equal(requested.at(-2).cursor, current.position);
    assert.equal(requested.at(-1).cursor, null);
    assert.equal(await history.getByText("Confirmed fills").count(), 0);

    reply = route => route.fulfill({ json: answer([current], current.position) });
    await refresh.click();
    await more.waitFor();
    assert.equal(await history.getByText("Confirmed fills").count(), 0);
    const graph = { source: "subgraph", deployment: "staging", indexedBlock: current.blockNumber };
    reply = (route, params) => route.fulfill({ json: answer(params.has("cursor") ? [older] : [current], null, graph) });
    await more.click();
    await history.getByText(/Indexed through block 69,473,992/).waitFor();
    assert.equal(requested.at(-2).cursor, current.position);
    assert.equal(requested.at(-1).cursor, null);
    assert.equal(await rows.count(), 1);

    const releaseOldAccount = Promise.withResolvers();
    const oldResponseDone = Promise.withResolvers();
    reply = async (route, params) => {
      if (params.get("caller").toLowerCase() === otherCaller) return route.fulfill({ json: answer([]) });
      await releaseOldAccount.promise;
      await route.fulfill({ json: answer([current]) }).catch(() => {}); // The old account's request can already be aborted.
      oldResponseDone.resolve();
    };
    await refresh.click();
    await history.getByText("Reading rebalance history…").waitFor();
    await page.evaluate(account => window.switchTestAccount(account), otherCaller);
    await history.getByText("No matching rebalances in the returned history.").waitFor();
    releaseOldAccount.resolve();
    await oldResponseDone.promise;
    assert.equal(requested.at(-1).caller, otherCaller);
    assert.equal(await rows.count(), 0);
    assert.equal(await page.getByRole("region", { name: "Your transaction" }).count(), 0);
    reply = route => route.fulfill({ json: answer([]) });
    await page.evaluate(({ key, hash, caller }) => {
      localStorage.setItem(key, hash);
      window.switchTestAccount(caller);
    }, { key: storageKey, hash, caller });
    const fresh = page.getByRole("region", { name: "Your transaction" });
    await fresh.getByRole("heading", { name: "Your rebalance receipt" }).waitFor();
    await history.getByText(/Waiting for it to appear in history/).waitFor();
    reply = route => route.fulfill({ json: answer([current]) });
    await refresh.click();
    await rows.first().waitFor();
    assert.equal(await history.getByText(/Waiting for it to appear in history/).count(), 0);
    assert.equal(await rows.count(), 1);
    await rows.first().getByRole("button", { name: "View fills" }).click();
    await history.getByText("Confirmed fills").waitFor();
    const diagram = history.getByRole("figure");
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await checkLayout(page, diagram);
    }
    assertReadOnly();
    console.log("History loading, empty and partial coverage, pagination, pending transaction isolation, outage, source replacement, account switch, confirmed run catch-up and mobile/desktop layouts passed.");
  } catch (error) {
    console.error((await page.locator("main").innerText()).slice(-2200));
    throw error;
  } finally { await page.close(); }
}


async function checkLayout(page, diagram) {
  for (const colorScheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await diagram.getByText("Confirmed fills").waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Wallet history should fit the viewport");
    const card = await diagram.boundingBox();
    assert(card && card.x >= 0 && card.x + card.width <= page.viewportSize().width + 1, "Both vaults must remain inside the viewport");
  }
}
