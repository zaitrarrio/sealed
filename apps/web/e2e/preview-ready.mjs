// Do not start the connected suite until the correct assets load on the preview.
import { chromium } from "@playwright/test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const site = "https://sealed-preview.gialabs.sh";
const relay = "https://sealed-relay-preview.gialabs.sh";
const revision = process.env.EXPECT_REV;
assert.match(revision ?? "", /^[0-9a-f]{40}$/);
assert.equal(process.env.SEALED_E2E_APP_URL, site);
assert.equal(process.env.SEALED_PREVIEW_URL, site);
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined,
});
async function check() {
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    const scripts = [];
    page.on("response", res => {
      if (res.request().resourceType() === "script" && new URL(res.url()).origin === site) {
        scripts.push(res.text().catch(() => ""));
      }
    });
    await page.goto(site, { timeout: 30_000 });
    const scan = page.getByTestId("scan-qr");
    if (!await scan.waitFor({ timeout: 15_000 }).then(() => true, () => false)) return false;
    await page.getByRole("button", { name: "Identity and devices" }).click();
    const version = await page.getByRole("dialog", { name: "Security & devices" }).innerText();
    assert.equal(new URL(page.url()).origin, site);
    const files = await Promise.all(scripts);
    return files.some(s => s.includes(revision) && s.includes(relay)) &&
      version.includes(revision.slice(0, 7));
  } finally {
    await page.close();
  }
}
try {
  const end = Date.now() + (process.argv.includes("--once") ? 0 : 360_000);
  while (!await check()) {
    if (Date.now() >= end) throw new Error("The preview is not serving this commit with the preview relay.");
    await delay(10_000);
  }
  console.log("Verified hosted revision", revision);
} finally {
  await browser.close();
}
