// Public, read-only journeys. The uploaded test files contain synthetic data only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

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
  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce", colorScheme: "light" });
    const page = await context.newPage();
    const errors = [], requests = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", r => requests.push(r.url() + (r.postData() ?? "")));
    const fits = async () => {
      const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      assert(documentWidth <= width, `${page.url()} is ${documentWidth}px wide at a ${width}px viewport`);
    };
    const onFirstScreen = async locator => {
      assert(await locator.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.height > 0 && box.top + scrollY >= 0 && box.bottom + scrollY <= innerHeight;
      }), "Expected on the first " + width + " × " + height + " screen: " + await locator.innerText());
    };
    const link = name => page.getByRole("link", { name, exact: true });
    const button = name => page.getByRole("button", { name, exact: true });
    const tab = name => page.getByRole("tab", { name, exact: true });
    const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal((await page.goto(app)).status(), 200);
    await fits();
    const picker = page.getByRole("button", { name: /^Switch to (light|dark) mode$/ });
    await picker.waitFor();
    assert.equal(await picker.innerText(), "", "The theme button is icon-only");
    assert.equal(await page.getByRole("combobox", { name: "Color theme" }).count(), 0);
    const waitForTheme = theme => page.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
    if (width === 1440) {
      const paper = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const waitForPaper = color => page.waitForFunction(expected => getComputedStyle(document.body).backgroundColor === expected, color);
      const light = await paper();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(previous => getComputedStyle(document.body).backgroundColor !== previous, light);
      const dark = await paper();
      await button("Switch to light mode").click();
      await waitForTheme("light");
      await waitForPaper(light);
      await page.reload();
      await button("Switch to dark mode").waitFor();
      await waitForTheme("light");
      await waitForPaper(light);
      await picker.focus();
      await page.keyboard.press("Space");
      await waitForTheme("dark");
      await page.emulateMedia({ colorScheme: "light" });
      await waitForPaper(dark);
      await page.keyboard.press("Enter");
      await waitForTheme("light");
      await waitForPaper(light);
      const sibling = await page.context().newPage();
      await sibling.goto(app + "/replay");
      await sibling.getByRole("button", { name: "Switch to dark mode", exact: true }).click();
      await waitForTheme("dark");
      await waitForPaper(dark);
      await sibling.evaluate(() => localStorage.removeItem("vennor.theme"));
      await waitForTheme(undefined);
      await waitForPaper(light);
      await sibling.close();
      const [nav, toggle, open, mast] = await Promise.all([
        page.getByRole("navigation", { name: "Application" }).boundingBox(), picker.boundingBox(),
        link("Open app").boundingBox(), page.locator("header").boundingBox(),
      ]);
      assert(nav && toggle && open && mast);
      assert(nav.x + nav.width <= toggle.x && toggle.x + toggle.width <= open.x,
        "Theme button sits between navigation and Open app");
      assert(Math.abs(open.x + open.width - mast.x - mast.width) < 1, "Open app is at the header's far right");
    } else {
      await button("Switch to dark mode").click();
      await waitForTheme("dark");
      await button("Switch to light mode").click();
      await waitForTheme("light");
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
    await link("Follow one rebalance").click();
    await page.waitForURL(app + "/replay");
    await heading("How it works");
    await heading("Follow one rebalance");
    assert.equal(await page.locator('h1').count(), 1);
    assert.equal(await page.locator('img[src*="sculpture"]').count(), 0);
    await link("Follow a public swap").click();
    await page.waitForURL(app + "/replay#how-it-works");
    await heading("One vault has 1 WETH to sell.");
    await page.getByText("Recorded benchmark · Local test assets", { exact: true }).waitFor();
    const flowTabs = page.getByRole("tablist", { name: "Follow the rebalance by role" }).getByRole("tab");
    await flowTabs.first().focus();
    const roles = [["Curator", "curator"], ["Trader", "trader"], ["Solver", "solver"], ["Liquidity provider", "lp"]];
    for (const [i, [role, accountRole]] of roles.entries()) {
      if (i > 0) await page.keyboard.press("ArrowRight");
      assert.equal(await flowTabs.nth(i).getAttribute("aria-selected"), "true");
      assert.equal(await page.getByRole("link", { name: new RegExp("^Open " + role.toLowerCase() + " workspace") }).getAttribute("href"), "/workspace?role=" + accountRole);
      assert(await page.locator('#flow-panel figure').evaluate(figure =>
        figure.querySelector('figcaption').getBoundingClientRect().bottom <= figure.getBoundingClientRect().bottom),
        role + " diagram must not clip its caption at " + width + "px");
      await fits();
    }
    await page.getByText("1,996.9955 USDC", { exact: true }).waitFor();
    await link("Present replay").click();
    await page.waitForURL(app + "/replay/flow/present#lp");
    await heading("Did my vault get its terms?");
    assert.equal(await page.getByRole("navigation", { name: "Application" }).count(), 0);
    if (width <= 390) {
      await page.evaluate(() => document.fonts.ready);
      for (const [role] of roles) await onFirstScreen(tab(role));
      await onFirstScreen(link("Exit presentation"));
    }
    const activeTab = tab("Liquidity provider");
    const stage = page.getByRole("tabpanel");
    const controls = [activeTab];
    if (width === 1440) controls.push(button("Replay from start"));
    controls.push(link("Exit presentation"), page.getByRole("link", { name: /^Open liquidity provider workspace/ }));
    const tabOrder = width <= 620 || height <= 700 ? [...controls, stage] : [stage, ...controls];
    await picker.focus();
    for (const stop of tabOrder) {
      await page.keyboard.press("Tab");
      assert(await stop.evaluate(el => el === document.activeElement), "Tab must follow the presentation layout at " + width + "px");
    }
    if (width === 320) {
      for (const viewport of [{ width: 1024, height: 800 }, { width, height }]) {
        await page.setViewportSize(viewport);
        await page.waitForFunction(first => {
          const scene = document.getElementById("flow-panel");
          const tabs = document.querySelector('[role="tablist"]');
          return !!(scene.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING) === first;
        }, viewport.width === 1024);
        assert(await stage.evaluate(el => el === document.activeElement));
        assert.equal(await activeTab.getAttribute("aria-selected"), "true");
      }
    }
    await page.keyboard.press("ArrowRight");
    await heading("One vault has 1 WETH to sell.");
    assert.equal(await page.locator('img[src*="sculpture"]').count(), 0);
    await page.getByRole("figure", { name: "Vault A’s rebalance order" }).getByText("1,990 USDC", { exact: true }).waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await heading("Finish just the remainder.");
    await page.keyboard.press("ArrowRight");
    await heading("Did my vault get its terms?");
    await page.keyboard.press("ArrowLeft");
    await heading("Finish just the remainder.");
    await fits();
    await page.keyboard.press("Escape");
    await page.waitForURL(app + "/replay#solver");
    await heading("Finish just the remainder.");
    await page.getByRole("navigation", { name: "Application" }).waitFor();
    await flowTabs.last().click();
    await heading("Did my vault get its terms?");
    await page.getByText("Inspect the recording", { exact: true }).click();
    assert.equal(await link("Download the benchmark JSON").getAttribute("href"), "/recordings/replay-benchmark");
    await page.getByRole("link", { name: /^Open liquidity provider workspace/ }).click();
    await heading("Vault A position preview");
    const pairPanel = page.getByRole("region", { name: "Onchain pair" });
    const vaultButton = name => pairPanel.getByRole("button", { name, exact: true });
    for (const name of ["Liquidity provider", "Curator", "Trader", "Solver", "Activity"]) await onFirstScreen(tab(name));
    await vaultButton("Vault B").focus();
    await page.keyboard.press("Space");
    await heading("Vault B position preview");
    assert.equal(new URL(page.url()).searchParams.get("vault"), "B");
    assert.equal(await vaultButton("Vault B").getAttribute("aria-pressed"), "true");
    await page.reload();
    await heading("Vault B position preview");
    await vaultButton("Vault A").click();
    await heading("Vault A position preview");
    await page.getByRole("region", { name: "Liquidity provider" }).getByRole("button", { name: "Connect to see your position", exact: true }).waitFor();
    const quotesBeforeTrader = requests.filter(request => request.includes("/api/quote-preview?")).length;
    await tab("Trader").click();
    await heading("Trade with the pool");
    assert.equal(await pairPanel.getByRole("article").count(), 2);
    assert.equal(await vaultButton("Vault A").count(), 0);
    const trader = page.getByRole("region", { name: "Trader" });
    assert.equal(await trader.getByRole("textbox", { name: "Amount to sell" }).inputValue(), "");
    await page.waitForTimeout(550);
    assert.equal(requests.filter(request => request.includes("/api/quote-preview?")).length, quotesBeforeTrader,
      "A normal Trader visit must wait for an amount before requesting a quote");
    await trader.getByRole("textbox", { name: "Amount to sell" }).fill("1");
    await trader.getByText(/This simulated swap returns|Trading not yet opened by the operator\./).first().waitFor({ timeout: 45_000 });
    assert.equal(await trader.getByRole("alert").count(), 0, "A valid amount must not raise an input error");
    for (const role of ["Curator", "Solver"]) {
      await tab(role).click();
      assert.equal(await tab(role).getAttribute("aria-selected"), "true");
      assert.match(page.url(), new RegExp("[?&]role=" + role.toLowerCase() + "(&|$)"), "The role tab keeps ?role= in step");
      await page.getByRole("region", { name: role === "Curator" ? "Set the terms of the rebalance" : "Settle the remaining inventory" })
        .getByRole("button", { name: role === "Curator" ? "Connect as a curator" : "Connect as a solver", exact: true }).waitFor();
    }
    // Activity needs no wallet, so it shows the public feed instead of a Connect button.
    await tab("Activity").click();
    await page.getByRole("heading", { name: "Onchain activity", exact: true }).waitFor();
    await page.getByText(/No wallet needed\./).first().waitFor();
    const header = page.getByRole("banner").first();
    const headerConnect = header.getByRole("button", { name: "Connect wallet", exact: true });
    await headerConnect.click();
    const walletDialog = page.getByRole("dialog");
    await walletDialog.waitFor();
    await fits();
    await page.keyboard.press("Escape");
    await walletDialog.waitFor({ state: "hidden" });
    assert(await headerConnect.evaluate(el => el === document.activeElement), "Closing the picker returns focus to Activity’s header trigger");
    // Every role tab is visible without sideways scrolling.
    const tabBoxes = await page.getByRole("navigation", { name: "Vault journeys" }).getByRole("tab").evaluateAll(tabs =>
      tabs.map(tab => { const box = tab.getBoundingClientRect(); return [box.left, box.right]; }));
    assert.equal(tabBoxes.length, 5);
    assert(tabBoxes.every(([left, right]) => left >= 0 && right <= width), "A role tab sits outside the viewport at " + width + "px");
    await tab("Trader").click();
    const traderConnect = trader.getByRole("button", { name: "Connect to trade", exact: true });
    await traderConnect.click();
    await walletDialog.waitFor();
    await walletDialog.getByText(/No wallet detected|WalletConnect/i).first().waitFor();
    await page.keyboard.press("Escape");
    await walletDialog.waitFor({ state: "hidden" });
    assert(await traderConnect.evaluate(el => el === document.activeElement));
    await fits();
    if (width === 320) {
      const phone = await browser.newContext({
        viewport: { width, height }, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      });
      try {
        await phone.addInitScript(() => {
          const provider = { on() {}, removeListener() {}, async request({ method }) {
            if (method === "eth_chainId") return "0x515";
            if (method === "eth_accounts") return [];
            throw Object.assign(Error("User rejected the request."), { code: 4001 });
          } };
          const info = { name: "Phone review wallet", rdns: "local.vennor.phone", uuid: "c7f69a3f-8f8e-47c5-b548-01b0c73e736d",
            icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
          window.addEventListener("eip6963:requestProvider", () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } })));
        });
        const mobile = await phone.newPage();
        await mobile.goto(app + "/workspace?role=activity");
        await mobile.getByRole("button", { name: "Connect wallet", exact: true }).click();
        const detected = mobile.getByRole("dialog").getByRole("button", { name: /Phone review wallet/i });
        assert(await detected.isEnabled(), "A wallet announced on iOS must be selectable without window.ethereum");
        await detected.click();
        await mobile.getByRole("dialog").getByRole("alert").filter({ hasText: /connection declined or unavailable/i }).waitFor();
        assert(await detected.isEnabled(), "The mobile picker offers the wallet again after a declined request");
      } finally { await phone.close(); }
    }
    if (width === 1440) {
      // Exercise a failed refresh after a verified read without relying on an upstream outage.
      const panel = page.getByRole("region", { name: "Onchain pair" });
      const base = served ?? await page.request.get(app + "/api/pair").then(r => r.json());
      assert.equal(base.vaults?.length, 2, "Read the selected manifest's trading pair before exercising refresh");
      const example = { ...base, blockNumber: "2468", symbols: ["VDB", "VDA"], stale: false,
        vaults: base.vaults.map((vault, i) => ({ ...vault, assets: [i === 0 ? "0.1" : "0.30", "0"] })) };
      let upstreamAvailable = true;
      const endpoint = /\/api\/pair(?:\?|$)/;
      await page.route(endpoint, route => upstreamAvailable ? route.fulfill({ json: example }) : route.fulfill({ status: 503 }));
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await panel.getByText(/Pair block 2468/).waitFor();
      await panel.getByRole("img", { name: "VDB: Vault A approximately 25%, Vault B approximately 75%", exact: true }).waitFor();
      await panel.getByRole("img", { name: "VDA: neither vault holds this token", exact: true }).waitFor();
      upstreamAvailable = false;
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await panel.getByText(/Showing the last verified block/).waitFor();
      assert(await panel.getByText(/Pair block 2468/).isVisible());
      upstreamAvailable = true;
      example.stale = true;
      await panel.getByRole("button", { name: "Retry pair" }).click();
      await panel.getByRole("alert").filter({ hasText: /The latest public pair read failed/ }).waitFor();
      example.stale = false;
      example.blockNumber = "2469";
      await panel.getByRole("button", { name: "Retry pair" }).click();
      await panel.getByText(/Pair block 2469/).waitFor();
      await page.evaluate(() => history.replaceState(history.state, "", location.search + "&source=review#invite=test"));
      await tab("Curator").click();
      await vaultButton("Vault B").click();
      const selection = new URL(page.url());
      assert.equal(selection.searchParams.get("role"), "curator");
      assert.equal(selection.searchParams.get("vault"), "B");
      assert.equal(selection.searchParams.get("source"), "review");
      assert.equal(selection.hash, "#invite=test");
      await tab("Liquidity provider").click();
      if (await panel.getByRole("button", { name: "Trading pair" }).count()) {
        await panel.getByRole("button", { name: "Trading pair" }).click();
      }
      example.hook = "0x0000000000000000000000000000000000000011";
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await panel.getByRole("alert").filter({ hasText: /does not match the selected deployment/ }).waitFor();
      await page.getByText("Position preview unavailable. Retry the public pair read above.").waitFor();
      assert.equal(await panel.getByRole("img").count(), 0);
      await vaultButton("Vault B").click();
      await heading("Vault B position preview");
      await page.unroute(endpoint);
    }
    await page.goto(app);
    await link(width > 760 ? "Open app" : "Live pair").click();
    await page.waitForURL(app + "/workspace");
    await heading("Vault workspace");
    assert.equal(await tab("Liquidity provider").getAttribute("aria-selected"), "true");
    await page.getByRole("region", { name: "Onchain pair" }).getByText(/Trading has (not )?opened/).waitFor({ timeout: 45_000 });
    assert.equal(await page.getByText(/Deposit-only cohort/).count(), 0, "A bare /workspace must show the trading pair");
    assert.equal(await page.getByRole("slider").count(), 0);
    if (width === 1440) {
      if (await button("Open cohort").count() === 0) {
        await page.goto(app + "/workspace?role=lp&pair=cohort");
        await page.getByText("The open cohort is unavailable. Showing the trading pair.", { exact: true }).waitFor();
        assert.equal(new URL(page.url()).searchParams.has("pair"), false);
      }
      await page.goto(app + "/workspace?role=unknown");
      await heading("Vault workspace");
      assert.equal(await tab("Liquidity provider").getAttribute("aria-selected"), "true");
      assert.equal(await page.getByText(/Deposit-only cohort/).count(), 0);
    }
    const runDemo = page.getByRole("link", { name: /^(Run a rebalance|Demo rebalance) →$/ });
    if (await runDemo.count()) {
      assert.equal(await runDemo.getAttribute("href"), "/workspace/run");
      await runDemo.click();
      await page.waitForURL(app + "/workspace/run");
      await heading("Run a rebalance");
      await page.getByRole("region", { name: "Rebalance order" }).waitFor();
      await heading("Demo vault A");
      await heading("Demo vault B");
      if (width === 390) {
        const wallet = await page.getByRole("region", { name: "Rebalance order" }).getByRole("button", { name: "Connect to rebalance", exact: true }).boundingBox();
        assert(wallet && wallet.y >= 0 && wallet.y + wallet.height <= 844, "Connect wallet must fit in the initial mobile viewport");
      }
      await fits();
      await link("Compare selling now and waiting").click();
    } else {
      await page.goto(app + "/workspace/run");
      await heading("That page does not exist.");
      assert.equal(await page.getByRole("heading", { name: "Run a rebalance", exact: true }).count(), 0);
      assert(await page.locator('meta[name="robots"]').evaluateAll(tags => tags.some(tag => tag.content.includes("noindex"))));
      await page.goto(app + "/workspace?view=compare");
    }
    await heading("Sell now or wait for public swaps?");
    const fill = page.getByRole("slider", { name: "Share filled by public swaps" });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const sliderBox = await fill.boundingBox();
    assert(sliderBox && sliderBox.y >= 0 && sliderBox.y + sliderBox.height <= height,
      "The entire comparison slider must fit in the initial viewport");
    await fill.focus();
    await fill.press("Home");
    await page.getByRole("status").filter({ hasText: /Waiting returns .* less/ }).waitFor();
    await fill.press("End");
    await page.getByRole("status").filter({ hasText: /Waiting returns .* more/ }).waitFor();
    await button("Use recorded fill").click();
    await fits();
    await link("Inspect the testnet receipt").click();
    await page.waitForURL(app + "/workspace/rebalance");
    await heading("Rebalance receipt");
    const archive = await page.request.get(app + "/workspace/rebalance/receipt.json").then(r => r.json());
    assert.deepEqual(await page.locator('main a[href*="/tx/"]').evaluateAll(links => links.map(a => a.href)),
      archive.transactions.map(tx => tx.explorerUrl));
    assert.equal(archive.transactions.length, 3);
    await fits();
    await page.getByRole("link", { name: /← Workspace/ }).click();
    await heading("Vault workspace");
    await page.goto(app + "/workspace?view=compare");
    await link("Preview a live swap").click();
    assert.equal(await tab("Trader").getAttribute("aria-selected"), "true");
    const sellAmount = trader.getByRole("textbox", { name: "Amount to sell" });
    assert.equal(await sellAmount.inputValue(), "1");
    if (width === 1440 && served?.tradingOpen) {
      const quoteApi = "**/api/quote-preview?*";
      await trader.getByText(/This simulated swap returns/).waitFor();
      await page.route(quoteApi, route => route.fulfill({ status: 503, json: { error: "Public RPC unavailable" } }));
      await trader.getByRole("button", { name: "Refresh quote" }).click();
      await trader.getByText("Public RPC unavailable").waitFor();
      await page.unroute(quoteApi);
      await trader.getByRole("button", { name: "Retry quote" }).click();
      await trader.getByText(/This simulated swap returns/).waitFor();
      assert.equal(await sellAmount.inputValue(), "1");
    }
    await page.getByRole("region", { name: "Onchain pair" }).getByText(/Trading has (not )?opened/).waitFor({ timeout: 45_000 });
    assert.equal(await page.getByText(/Deposit-only cohort/).count(), 0, "A bare /workspace must show the trading pair");
    await tab("Liquidity provider").click();
    await heading("Vault workspace");
    assert.equal(await fill.count(), 0, "The comparison yields to the selected LP task");
    await page.goto(app + "/replay/flow");
    const replayNavigation = page.getByRole("navigation", { name: "Application" })
      .getByRole("link", { name: "How it works", exact: true });
    assert.equal(await replayNavigation.getAttribute("href"), "/replay");
    await replayNavigation.click();
    await page.waitForURL(app + "/replay");
    await heading("How it works");
    await page.getByText("Between the vaults", { exact: true }).waitFor();
    await page.getByText("Through the solver", { exact: true }).waitFor();
    await page.goto(app + "/replay/flow#solver");
    await page.waitForURL(app + "/replay#solver");
    await heading("Finish just the remainder.");
    await page.goto(app + "/replay/solver");
    await link("← Follow the rebalance").click();
    await page.waitForURL(app + "/replay#solver");
    await heading("Finish just the remainder.");
    await page.getByRole("link", { name: /^Compare vault crossing/ }).click();
    await page.waitForURL(app + "/replay#replay");
    await heading("How it works");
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
    if (width < 400) {
      await page.evaluate(() => document.fonts.ready);
      const decision = page.getByRole("region", { name: "Decline this pairing." });
      await onFirstScreen(decision.getByText("Synthetic decision", { exact: true }));
      for (const gain of ["−1", "+8"]) await onFirstScreen(decision.getByText(gain, { exact: true }));
      assert.equal(await button("Files").getAttribute("aria-expanded"), "false");
      assert.equal(await button("Export review").count(), 0);
      await button("My quotes").click();
      await heading("Awaiting terms.");
      await page.getByText("Private decision", { exact: true }).waitFor();
      assert.equal(await button("Files").getAttribute("aria-expanded"), "true");
      assert(await page.getByLabel("Open JSON").isVisible());
      await button("Synthetic example").click();
      await heading("Decline this pairing.");
      await button("Files").click();
    }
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
    await context.close();
    console.log(engine.name(), width, "landing, four role scenes, presentation controls, disconnected workspace, four crossing modes, private quote review and overlap files passed");
  }
} finally {
  await browser.close();
}
