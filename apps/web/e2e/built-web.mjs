/** Open the optimized client without contacting a hosted app, relay or identity provider. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const revision = execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim();
const origin = "https://localhost";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.origin !== origin || !/^\/[\w./-]+$/.test(path) || path.includes("..")) return route.abort();
    const file = fileURLToPath(new URL("../dist" + path, import.meta.url));
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return route.abort();
    await route.fulfill({ path: file });
  });
  await page.goto(origin);
  try {
    await page.getByTestId("scan-qr").waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Identity and devices" }).click();
    const drawer = page.getByRole("dialog", { name: "Security & devices" });
    assert.ok((await drawer.innerText()).includes(revision.slice(0, 7)), "Unexpected build revision");
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: /Get started/ }).click();
    await page.getByTestId("device-label").waitFor();
  } finally {
    assert.deepEqual(errors, [], "Standard client startup errors: " + errors.join(", "));
  }
  console.log("Verified optimized standard startup", revision);
} finally {
  await browser.close();
}
