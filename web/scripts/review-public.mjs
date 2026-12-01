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
    const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const link = name => page.getByRole("link", { name, exact: true });
    const button = name => page.getByRole("button", { name, exact: true });
    const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal((await page.goto(app)).status(), 200);
    await fits();
    await page.getByText("See each vault’s outcome", { exact: false }).click();
    await page.getByText("−43.52 USDC", { exact: true }).waitFor();
    await link("Replay a rebalance").click();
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
    console.log(engine.name(), width, "home, four replays, private quote review and overlap files passed");
  }
} finally {
  await browser.close();
}
