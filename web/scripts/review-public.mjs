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
    const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal((await page.goto(app)).status(), 200);
    await fits();
    assert.equal(await link("Open app").getAttribute("href"), "/workspace");
    assert.equal(await link("Evidence").getAttribute("href"), "/evidence");
    assert.equal(await link("Compare the two-vault route").getAttribute("href"), "/replay");
    assert.match(await link("Seed transaction").getAttribute("href"), /0x6c86da62d020d6507c9d36c3a0da25b5753cb5266c7fc45cc471d3e986de208b$/);
    assert.match(await link("Verified hook source").getAttribute("href"), /1301\/0x9e929181cBbEc28CACb3718B2196F552Da392Ac8$/);
    await page.getByText("See each vault’s outcome", { exact: false }).click();
    await page.getByText("−43.52 USDC", { exact: true }).waitFor();
    await link("Follow one rebalance").click();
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
    assert.equal(await link("Open evidence console").getAttribute("href"), "/evidence");
    await page.getByRole("link", { name: /^Open liquidity provider workspace/ }).click();
    await heading("Your share of the vault");
    await button("Trader").click();
    await heading("Trade against the pool");
    await page.getByText("Connect a wallet to check its permissions for this vault.", { exact: true }).waitFor();
    await button("Connect wallet").click();
    await page.getByText(/enable a browser wallet extension/).waitFor();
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
    console.log(engine.name(), width, "landing, four role scenes, presentation controls, disconnected workspace, four crossing modes, private quote review and overlap files passed");
  }
} finally {
  await browser.close();
}
