// Public, read-only journeys. The uploaded test files contain synthetic data only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { rebalanceReceipt } from "../lib/rebalance-receipt.ts";

const [app] = process.argv.slice(2);
assert.match(app ?? "", /^(?:http:\/\/127\.0\.0\.1:\d+|https:\/\/usevennor\.vercel\.app)$/);
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.WEBKIT_PATH ? webkit : chromium;
const browser = await engine.launch({ executablePath: process.env.WEBKIT_PATH || process.env.CHROMIUM_PATH || undefined });
const jsonFile = value => ({ name: "synthetic-review.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });

async function downloadJson(page, button) {
  const [file] = await Promise.all([page.waitForEvent("download"), button.click()]);
  return JSON.parse(await readFile(await file.path(), "utf8"));
}

try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 900 : 844 }, reducedMotion: "reduce" });
    const errors = [], requests = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", r => requests.push(r.url() + (r.postData() ?? "")));
    const fits = async () => {
      const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      assert(documentWidth <= width, `${page.url()} is ${documentWidth}px wide at a ${width}px viewport`);
    };
    const link = name => page.getByRole("link", { name, exact: true });
    const button = name => page.getByRole("button", { name, exact: true });
    const tab = name => page.getByRole("tab", { name, exact: true });
    const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal((await page.goto(app)).status(), 200);
    await fits();
    const picker = page.getByRole("combobox", { name: "Color theme" });
    assert.equal(await picker.inputValue(), "system");
    if (width === 1440) {
      const paper = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const waitForPaper = color => page.waitForFunction(expected => getComputedStyle(document.body).backgroundColor === expected, color);
      await page.emulateMedia({ colorScheme: "light" });
      const light = await paper();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(previous => getComputedStyle(document.body).backgroundColor !== previous, light);
      const dark = await paper();
      await picker.selectOption("light");
      await waitForPaper(light);
      await page.reload();
      await page.waitForFunction(() => document.querySelector('select[aria-label="Color theme"]').value === "light");
      await waitForPaper(light);
      await picker.selectOption("dark");
      await page.emulateMedia({ colorScheme: "light" });
      await waitForPaper(dark);
      await picker.selectOption("system");
      await waitForPaper(light);
    }
    // Phones swap Open app for the compact four-item nav the inner pages show; Live pair opens the same workspace.
    if (width > 760) assert.equal(await link("Open app").getAttribute("href"), "/workspace");
    else {
      const nav = page.getByRole("navigation", { name: "Application" });
      for (const [name, href] of [["How it works", "/replay/flow"], ["Live pair", "/workspace"], ["Quotes", "/review"], ["Simulations", "/pilot"]]) {
        assert.equal(await nav.getByRole("link", { name, exact: true }).getAttribute("href"), href);
      }
    }
    assert.equal(await link("Compare the two-vault route").getAttribute("href"), "/replay");
    // Explorer links appear only when the app serves the public deployment; a fork manifest (the rehearsal env) hides them.
    const served = await page.request.get(app + "/api/pair").then(r => r.ok() ? r.json() : null, () => null);
    const explorable = served ? served.publicNetwork === true : await link("Verified hook source").count() > 0;
    if (explorable) {
      assert.match(await link("Seed transaction").getAttribute("href"), /^https:\/\/unichain-sepolia\.blockscout\.com\/tx\/0x[0-9a-f]{64}$/);
      const hookSource = await link("Verified hook source").getAttribute("href");
      assert.match(hookSource, /^https:\/\/repo\.sourcify\.dev\/1301\/0x[0-9a-fA-F]{40}$/);
      if (served) assert.equal(hookSource.slice(-42).toLowerCase(), served.hook.toLowerCase());
    } else {
      assert.equal(await link("Seed transaction").count(), 0);
      assert.equal(await link("Verified hook source").count(), 0);
      await page.waitForLoadState("networkidle").catch(() => {});
      assert.equal(await page.locator('a[href*="blockscout.com/address/"]').count(), 0, "A fork deployment has no explorer links");
    }
    if (served?.publicNetwork) {
      const footerHook = page.getByRole("navigation", { name: "Project links" }).getByRole("link", { name: "Hook on Blockscout", exact: true });
      await footerHook.waitFor();
      assert.equal((await footerHook.getAttribute("href")).slice(-42).toLowerCase(), served.hook.toLowerCase());
    }
    await page.getByText("See each vault’s outcome", { exact: false }).click();
    await page.getByText("−43.52 USDC", { exact: true }).waitFor();
    const fill = page.getByRole("slider", { name: "Share bought by public swaps" });
    await fill.focus();
    await fill.press("Home");
    await page.getByText("12.00 USDC less.", { exact: true }).waitFor();
    await fill.press("End");
    await page.getByText("8.00 USDC more.", { exact: true }).waitFor();
    await link("Inspect a testnet rebalance").click();
    await page.waitForURL(app + "/rebalance");
    await heading("Rebalance receipt");
    const recording = page.locator('a[href="/recordings/sepolia-rebalance.json"]');
    await recording.waitFor();
    const archive = await page.request.get(app + await recording.getAttribute("href"));
    assert.equal(archive.status(), 200);
    const receipt = await archive.json();
    assert.equal(receipt.chainId, 1301);
    const order = rebalanceReceipt(receipt.rows);
    assert(order?.settlement && order.fills.length, "The archived order must have a public fill and a solver settlement");
    for (const [name, rows] of [
      ["Order opened", [order.opened]],
      ["Public swaps", order.fills],
      ["Solver remainder", [order.settlement]],
    ]) {
      const stage = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });
      const anchors = stage.getByRole("link");
      await anchors.first().waitFor();
      assert.deepEqual(await anchors.evaluateAll(links => links.map(a => a.href)),
        rows.map(row => "https://unichain-sepolia.blockscout.com/tx/" + row.txHash));
    }
    await page.getByText(/^Gross proceeds .*Solver fee/).waitFor();
    await fits();
    await page.goto(app);
    await link("Watch a swap fill it").click();
    await page.waitForURL(app + "/replay/flow");
    await heading("One vault has 1 WETH to sell.");
    await page.getByText("Recorded benchmark · Local test assets", { exact: true }).waitFor();
    const flowTabs = page.getByRole("tablist", { name: "Follow the rebalance by role" }).getByRole("tab");
    await flowTabs.first().focus();
    const roles = [["Curator", "curator"], ["Trader", "trader"], ["Solver", "solver"], ["Liquidity provider", "lp"]];
    for (const [i, [role, accountRole]] of roles.entries()) {
      if (i > 0) await page.keyboard.press("ArrowRight");
      assert.equal(await flowTabs.nth(i).getAttribute("aria-selected"), "true");
      assert.equal(await page.getByRole("link", { name: new RegExp("^Open " + role.toLowerCase() + " workspace") }).getAttribute("href"), "/workspace?role=" + accountRole);
      await fits();
    }
    await page.getByText("1,996.9955 USDC", { exact: true }).waitFor();
    await link("Present replay").click();
    await page.waitForURL(app + "/replay/flow/present#lp");
    await heading("Did my vault get its terms?");
    assert.equal(await page.getByRole("navigation", { name: "Application" }).count(), 0);
    await page.keyboard.press("ArrowLeft");
    await heading("Finish just the remainder.");
    await page.keyboard.press("ArrowRight");
    await heading("Did my vault get its terms?");
    await fits();
    await page.keyboard.press("Escape");
    await page.waitForURL(app + "/replay/flow#lp");
    await heading("Did my vault get its terms?");
    await page.getByRole("navigation", { name: "Application" }).waitFor();
    await page.getByText("Inspect the recording", { exact: true }).click();
    assert.equal(await link("Download the benchmark JSON").getAttribute("href"), "/recordings/replay-benchmark");
    await page.getByRole("link", { name: /^Open liquidity provider workspace/ }).click();
    await heading("Vault position preview");
    await page.getByRole("region", { name: "Liquidity provider" }).getByRole("button", { name: "Connect wallet", exact: true }).waitFor();
    await tab("Trader").click();
    await heading("Trade with the pool");
    const trader = page.getByRole("region", { name: "Trader" });
    const tradingState = page.getByRole("region", { name: "Onchain pair" }).getByText(/Trading has (not )?opened/);
    await tradingState.waitFor({ timeout: 45_000 });
    const amount = trader.getByRole("textbox", { name: "Amount to sell" });
    if ((await tradingState.textContent()).includes("Trading has opened")) {
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === "/api/quote-preview"),
        amount.fill("1"),
      ]);
      assert.equal(response.status(), 200);
      const quote = await response.json();
      assert(Number(quote.amountOut) > 0 && /^\d+$/.test(quote.blockNumber), "An active pair must return a priced quote");
      await trader.getByText("Preview, connect to execute", { exact: true }).waitFor();
      await trader.getByText("About " + quote.amountOut + " " + quote.symbolOut + " at block " + quote.blockNumber + ".", { exact: false }).waitFor();
    } else {
      await amount.fill("1");
      await trader.getByText(/Trading not yet opened by the operator\./).waitFor();
      assert.equal(await trader.getByRole("link", { name: /Watch it happen/ }).getAttribute("href"), "/replay/flow");
    }
    assert.equal(await trader.getByRole("alert").count(), 0, "A valid amount must not raise an input error");
    for (const role of ["Curator", "Solver"]) {
      await tab(role).click();
      assert.equal(await tab(role).getAttribute("aria-selected"), "true");
      assert.match(page.url(), new RegExp("[?&]role=" + role.toLowerCase() + "(&|$)"), "The role tab keeps ?role= in step");
      await page.getByRole("region", { name: role === "Curator" ? "Set the terms of the rebalance" : "Settle the remaining inventory" })
        .getByRole("button", { name: "Connect wallet", exact: true }).waitFor();
    }
    // Activity needs no wallet, so it shows the public feed instead of a Connect button.
    await tab("Activity").click();
    await page.getByRole("heading", { name: "Onchain activity", exact: true }).waitFor();
    await page.getByText(/No wallet needed\./).first().waitFor();
    // Every role tab is visible without sideways scrolling.
    const tabBoxes = await page.getByRole("navigation", { name: "Vault journeys" }).getByRole("tab").evaluateAll(tabs =>
      tabs.map(tab => { const box = tab.getBoundingClientRect(); return [box.left, box.right]; }));
    assert.equal(tabBoxes.length, 5);
    assert(tabBoxes.every(([left, right]) => left >= 0 && right <= width), "A role tab sits outside the viewport at " + width + "px");
    await tab("Trader").click();
    await trader.getByRole("button", { name: "Connect wallet", exact: true }).click();
    await trader.getByText(/No browser wallet found/).waitFor();
    await fits();
    if (width === 1440) {
      // Exercise a failed refresh after a verified read without relying on an upstream outage.
      const panel = page.getByRole("region", { name: "Onchain pair" });
      const example = { environment: "Test fixture", blockNumber: "2468", timestamp: 1796144972,
        symbols: ["VDB", "VDA"], tradingOpen: false, publicNetwork: false,
        vaults: ["A", "B"].map(address => ({ address, phase: "Setup", assets: ["100", "100"], supply: "1" })) };
      let upstreamAvailable = true;
      await page.route("**/api/pair", route => upstreamAvailable ? route.fulfill({ json: example }) : route.fulfill({ status: 503 }));
      await panel.getByRole("button", { name: "Refresh" }).click();
      await panel.getByText(/block 2468/).waitFor();
      upstreamAvailable = false;
      await panel.getByRole("button", { name: "Refresh" }).click();
      await panel.getByText(/Showing the last verified block/).waitFor();
      assert(await panel.getByText(/block 2468/).isVisible());
      upstreamAvailable = true;
      example.blockNumber = "2469";
      await panel.getByRole("button", { name: "Refresh" }).click();
      await panel.getByText(/block 2469/).waitFor();
      await page.unroute("**/api/pair");
    }
    // A bare /workspace (the header's Live pair and the home page's Open app) opens the trading pair, never the cohort.
    await page.goto(app + "/workspace");
    await page.getByRole("region", { name: "Onchain pair" }).getByText(/Trading has (not )?opened/).waitFor({ timeout: 45_000 });
    assert.equal(await page.getByText(/Deposit-only cohort/).count(), 0, "A bare /workspace must show the trading pair");
    await page.goto(app + "/replay/flow");
    await page.getByRole("link", { name: /^Compare vault crossing/ }).click();
    await heading("Rebalance replay");
    const production = "https://usevennor.vercel.app";
    const evidence = await readFile(new URL("../public/evidence.json", import.meta.url));
    const run = JSON.parse(evidence).runId;
    if (width === 1440) {
      const response = await page.request.get(app + "/recordings/replay-benchmark");
      assert.equal(response.status(), 200);
      assert((await response.body()).equals(evidence));
    }
    for (const [label, path] of [["Off", "opposing/off"], ["Same direction", "same/off"], ["On", "same/on"], ["Opposing", ""]]) {
      await link(label).click();
      const view = "/replay" + (path ? "/" + path : "");
      const card = "/recordings/replay-card/" + (path || "opposing/on").replace("/", "-");
      await page.waitForURL(app + view);
      assert.equal(await link("Download replay card").getAttribute("href"), card + ".svg");
      assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"), production + view);
      for (const meta of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
        assert.equal(await page.locator(meta).getAttribute("content"), production + card + ".png");
      }
      if (width === 1440) {
        const svg = await page.request.get(app + card + ".svg");
        assert.equal(svg.status(), 200);
        assert.match(svg.headers()["content-disposition"], /attachment/);
        assert.match(svg.headers()["content-type"], /image\/svg\+xml/);
        const vector = await svg.text();
        assert(vector.includes("Run " + run) && vector.includes(production + view));
        const png = await page.request.get(app + card + ".png");
        assert.equal(png.status(), 200);
        const bytes = await png.body();
        assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1200, 675]);
      }
      await fits();
    }
    await link("Review your own quotes").click();
    await heading("Decline this pairing.");
    const bid = page.getByRole("textbox", { name: "Paired transfer for the full size in USDC" });
    await bid.fill("1999");
    await heading("Both sides improve.");
    const sample = await downloadJson(page, button("Export review"));
    assert.equal(sample.outcome.status, "improves");
    const marker = "private-browser-test-only";
    sample.review.origin = "operator";
    sample.review.paired.source = marker;
    sample.outcome.status = "decline";
    await page.getByLabel("Open JSON").setInputFiles(jsonFile(sample));
    await page.getByText("Review opened locally. The outcome was recalculated.").waitFor();
    await heading("Both sides improve.");
    await page.locator("summary").filter({ hasText: "Paired quote" }).click();
    await page.getByLabel("Expires at (UTC)", { exact: true }).first().fill("2026-11-01T10:02");
    await heading("Awaiting terms.");
    await page.getByRole("combobox", { name: /Quote firmness/ }).selectOption("firm");
    await heading("Both sides improve.");
    await bid.fill("1993");
    await heading("Awaiting terms.");
    await fits();
    await page.goto(app + "/review#overlap");
    await heading("2 candidate pairs");
    const tape = async name => (await page.request.get(app + "/request-tape-" + name + ".json")).json();
    const left = await tape("a"), right = await tape("b");
    left.vault = marker;
    const leftInput = page.getByLabel("Open vault A tape"), rightInput = page.getByLabel("Open vault B tape");
    await leftInput.setInputFiles(jsonFile(left));
    await page.getByText("Waiting for a file", { exact: true }).waitFor();
    await rightInput.setInputFiles(jsonFile(right));
    await heading("2 candidate pairs");
    const result = await downloadJson(page, button("Download overlap result"));
    assert.deepEqual(result.vaults.map(v => [v.total, v.withCandidate]), [[3, 1], [3, 2]]);
    assert.equal(result.vaults[0].vault, marker);
    assert.equal(result.candidates.length, 2);
    await leftInput.setInputFiles(jsonFile({}));
    await page.getByText(/Use a Vennor request tape/).waitFor();
    assert.equal(await button("Download overlap result").count(), 0);
    assert(requests.every(request => !request.includes(marker)));
    assert.deepEqual(errors, []);
    await fits();
    await page.close();
    console.log(engine.name(), width, "landing, receipt stages, four role scenes, presentation controls, disconnected workspace, four crossing modes, private quote review and overlap files passed");
  }
} finally {
  await browser.close();
}
