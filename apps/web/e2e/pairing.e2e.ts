/** S02–S03. No messages are sent. Independent devices use real WebAuthn and local D1. */
import { expect, test, type Browser, type Page } from "@playwright/test";

test.describe.configure({ timeout: 360_000 });
// The local exchange contains single-use secrets. Do not retain browser network traces.
test.use({ trace: "off", actionTimeout: 45_000 });

async function device(browser: Browser) {
  const page = await browser.newPage({ baseURL: process.env.SEALED_E2E_APP_URL ?? "http://localhost:5173" });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  return page;
}

async function setup(page: Page, name: string) {
  await page.getByTestId("device-label").fill(name);
  await page.getByTestId("create-identity").click();
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  await page.getByTestId("confirm-create").click();
  await page.getByTestId("register-passkey").click();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByTestId("finish-onboarding").click();
  await expect(page).not.toHaveURL(/\/welcome/);
}

// Capture before creating a QR or revealing a comparison code. No fragment or link in the image.
async function layout(page: Page, screen: string) {
  const capture = process.env.SIGNAL_CAPTURES;
  const original = page.viewportSize();
  for (const [width, height] of [[1360, 930], [393, 852], [320, 615], [820, 1040]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), screen).toBeLessThanOrEqual(width);
    if (capture) await page.screenshot({ path: capture + "/" + screen + "-" + width + ".png", animations: "disabled" });
  }
  if (original) await page.setViewportSize(original);
}

async function invite(page: Page) {
  await page.goto("/invite");
  await expect(page.getByTestId("create-invitation")).toBeEnabled();
  await layout(page, "invite");
  await page.getByTestId("create-invitation").click();
  await page.getByRole("button", { name: "QR code", exact: true }).click();
  const link = await page.getByTestId("invitation-qr").getAttribute("data-code");
  if (!link) throw new Error("No pairing QR rendered");
  return link;
}

test("S02 invitation survives setup and reload, both confirmations persist one contact each", async ({ browser }) => {
  const a = await device(browser);
  const b = await device(browser);
  try {
    await a.goto("/welcome");
    await setup(a, "Sam");
    const link = await invite(a);
    await a.goto("/inbox");
    await b.goto(link);
    await expect(b.getByRole("link", { name: "Set up to review" })).toBeVisible();
    await layout(b, "incoming");
    await b.getByRole("link", { name: "Set up to review" }).click();
    await setup(b, "Riley");
    await expect(b.getByTestId("accept-invitation")).toBeVisible();
    expect(new URL(b.url()).hash).toBe("");
    await b.reload();
    await expect(b.getByTestId("accept-invitation")).toBeVisible();
    await b.getByTestId("accept-invitation").click();
    const digits = await b.getByTestId("remote-pair-sas").textContent();
    expect(digits).toMatch(/^\d{3} \d{3}$/);
    await a.reload();
    await a.getByRole("button", { name: /Compare pairing digits/ }).click();
    await a.getByRole("link", { name: "Compare pairing digits" }).click();
    await expect(a.getByTestId("remote-pair-sas")).toHaveText(digits!);
    await b.getByTestId("confirm-invitation").click();
    await expect(b.getByText("Waiting for their confirmation.")).toBeVisible();
    await b.goto("/contacts");
    await expect(b.getByText(/No contacts yet/)).toBeVisible();
    await expect(b.getByTestId("contact-row")).toHaveCount(0);
    await a.getByTestId("confirm-invitation").click();
    await expect(a.getByText("Both people confirmed the pairing.")).toBeVisible();
    await b.goto(link);
    await expect(b.getByText("Both people confirmed the pairing.")).toBeVisible();
    for (const [page, other] of [[a, "Riley"], [b, "Sam"]] as const) {
      await page.goto("/contacts");
      await expect(page.getByTestId("contact-row")).toHaveCount(1);
      await expect(page.getByTestId("contact-row")).toContainText(other);
      await page.reload();
      await expect(page.getByTestId("contact-row")).toHaveCount(1);
    }
    if (process.env.SIGNAL_CAPTURES) {
      await a.goto("/");
      await expect(a.getByText("Paired contacts", { exact: true })).toBeVisible();
      await layout(a, "returning");
    }
  } finally { await Promise.all([a.close(), b.close()]); }
});

test("S03 a revoked invitation cannot be accepted on a fresh device", async ({ browser }) => {
  const a = await device(browser);
  const b = await device(browser);
  try {
    await a.goto("/welcome");
    await setup(a, "Sam");
    const link = await invite(a);
    await a.getByRole("button", { name: "Revoke invitation" }).click();
    await expect(a.getByText(/Invitation cancelled/)).toBeVisible();
    await b.goto(link);
    await expect(b.getByText(/Invitation closed or already used/)).toBeVisible();
    await expect(b.getByTestId("accept-invitation")).toHaveCount(0);
    expect(new URL(b.url()).hash).toBe("");
  } finally { await Promise.all([a.close(), b.close()]); }
});
