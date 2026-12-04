import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [app] = process.argv.slice(2);
assert.match(app ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const receipt = await readJson("../../evidence/buyback-rehearsal.json");
const sample = await readJson("../public/pilot-depth-example.json");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(app + "/pilot");
    const button = name => page.getByRole("button", { name, exact: true });
    const click = name => button(name).click();
    const status = page.getByRole("status").filter({ visible: true }).first();
    const checkStatus = async text => { await page.getByText(text, { exact: true }).filter({ visible: true }).waitFor(); };
    const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const tableFits = async name => {
      const table = page.getByRole("table", { name });
      assert(await table.evaluate(el => el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right + 1),
        name + " must fit inside its panel at " + width + "px");
    };
    await checkStatus("Decline these terms");
    if (width <= 390) {
      const comparison = page.getByRole("region", { name: "Quote comparison in USDC" });
      assert.deepEqual(await comparison.locator("h4").allTextContents(), ["Vault receives", "Buyer pays"]);
      for (const [i, gain] of ["6", "−1.2"].entries()) {
        const ledger = comparison.locator("dl").nth(i);
        assert.deepEqual(await ledger.locator("dt").allTextContents(), ["Improvement", "Outside route", "Proposed net"]);
        assert.equal(await ledger.locator("dd").first().innerText(), gain);
        assert(await ledger.evaluate(el => [...el.querySelectorAll("dd")].every(dd =>
          dd.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1)));
      }
    } else {
      await tableFits("Quote comparison in USDC");
    }
    assert(await button("Record simulated fill").isDisabled());
    for (let round = 1; round <= 2; round++) {
      await click("Request fairer mock bid");
      await checkStatus("Both sides improve");
      await click("Record simulated fill");
      await checkStatus("Simulated fill recorded");
      await click("Open next buyback");
    }
    assert(await button("Request fairer mock bid").isDisabled());
    await click("Use vault fallback");
    await checkStatus("Vault fallback selected");
    assert.equal(await page.getByRole("list", { name: "Buyback history" }).getByRole("listitem").count(), 3);
    await page.getByText("Inspect the recorded buyback on a local test chain").click();
    const response = await page.request.get(app + "/recordings/buyback");
    assert.deepEqual(await response.json(), receipt);
    await fits();

    await click("Depth target");
    await checkStatus("50.0% of observed time within target");
    await tableFits("Pool-only observations");
    await page.getByRole("slider").fill("40");
    await checkStatus("100.0% of observed time within target");
    await page.getByText("Use your own pool observations").click();
    const file = page.getByLabel("Open observations locally");
    const importSeries = series => file.setInputFiles({ name: "series.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(series)) });
    await importSeries({ ...sample, intervals: [], managementCharges: { usdcAtoms: "1000000", source: "demo receipts" } });
    await checkStatus("No two-sided observations");
    await page.getByText(/1 USDC · Source: demo receipts/).waitFor();
    await importSeries({ ...sample, intervals: [null] });
    await page.getByRole("alert").filter({ hasText: "Each interval needs" }).waitFor();
    await checkStatus("No two-sided observations");
    await click("Restore synthetic example");
    await checkStatus("100.0% of observed time within target");
    await fits();

    await click("LP cash exit");
    await checkStatus("Summermute OTC offers 2,002 USDC net");
    await tableFits("Cash alternatives for this redemption");
    await page.getByLabel("Minimum total cash").fill("2010");
    await checkStatus("Keep the in-kind exit available");
    await page.getByLabel("Minimum total cash").fill("1995");
    await click("Advance 5 seconds");
    await click("Advance 5 seconds");
    await checkStatus("KeyPebble Capital offers 2,000 USDC net");
    await click("Advance 5 seconds");
    await checkStatus("Keep the in-kind exit available");
    await fits();

    await click("Rebalance & buyback");
    await checkStatus("Vault fallback selected");
    await page.reload();
    for (let i = 0; i < 6; i++) await click("Advance 5 seconds");
    await checkStatus("Quote expired");
    assert(await button("Use vault fallback").isDisabled());
    await click("Close without filling");
    assert.match(await status.innerText(), /Closed without a fill/);
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Verified operator pilot at " + width + "px");
  }
} finally {
  await browser.close();
}
