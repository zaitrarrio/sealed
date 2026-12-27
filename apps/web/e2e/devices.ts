import { expect, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

export const APP = process.env["SEALED_E2E_APP_URL"] ?? "http://localhost:5173";

async function virtualAuthenticator(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

export async function newDevice(browser: import("@playwright/test").Browser, label: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: APP, acceptDownloads: true });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(`[${label}] pageerror:`, e.message));
  await virtualAuthenticator(context, page);
  return { context, page };
}

export async function onboard(page: Page, label: string): Promise<void> {
  await page.goto("/welcome");
  await page.getByTestId("device-label").fill(label);
  await page.getByTestId("create-identity").click();
  await page.getByTestId("confirm-create").click();
  await page.getByTestId("register-passkey").click();
  // Paper key step: create one to exercise the flow, confirm it was written down.
  await expect(page.getByTestId("create-paper-key")).toBeVisible();
  await page.getByTestId("create-paper-key").click();
  await expect(page.getByTestId("paper-key")).toBeVisible();
  await page.getByLabel("I have printed or written it down").check();
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByTestId("finish-onboarding").click();
  await expect(page.getByTestId("action-share")).toBeVisible();
}

export async function saveDownload(page: Page, testId: string): Promise<Buffer> {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId(testId).click()]);
  const path = await download.path();
  if (!path) throw new Error("download has no path");
  return readFileSync(path);
}

export async function comparePairingCodes(a: Page, b: Page): Promise<void> {
  await a.goto("/pair");
  await b.goto("/pair");
  const codeA = (await a.getByTestId("pairing-code").getAttribute("data-code"))!;
  const codeB = (await b.getByTestId("pairing-code").getAttribute("data-code"))!;
  // "Scan" through the paste field (same handler as the camera).
  for (const [page, other] of [
    [a, codeB],
    [b, codeA],
  ] as const) {
    await page.getByTestId("pair-scan-tab").click();
    await page.getByTestId("paste-code").fill(other);
    await page.getByRole("button", { name: "Use this code" }).click();
  }
  const sasA = (await a.getByTestId("pair-sas").textContent())?.trim();
  const sasB = (await b.getByTestId("pair-sas").textContent())?.trim();
  expect(sasA).toMatch(/^\d{3} \d{3}$/);
  expect(sasA).toBe(sasB);
}
