/** Real local relay, platform passkeys and UI pairing. No test-only hooks in production. */
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

const button = (p: Page, name: string) => p.getByRole("button", { name, exact: true });
const fixture = { name: "Log.txt", mimeType: "text/plain", buffer: Buffer.from("Synthetic field observation 138.\n") };

async function enroll(p: Page, name: string) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await p.goto("/welcome");
  await p.getByTestId("device-label").fill(name);
  await p.getByTestId("create-identity").click();
  await p.getByTestId("confirm-create").click();
  await p.getByTestId("register-passkey").click();
  const skip = button(p, "Skip for now");
  await expect(skip.or(p.getByTestId("finish-onboarding"))).toBeVisible();
  if (await skip.isVisible()) await skip.click();
  await p.getByTestId("finish-onboarding").click();
  await expect(p).not.toHaveURL(/welcome/);
}

async function inspect(p: Page, screen: string) {
  const previous = p.viewportSize();
  for (const [width, height] of [[1360,930],[393,852],[320,615],[820,1040]] as const) {
    await p.setViewportSize({ width, height });
    await p.evaluate(() => document.fonts.ready);
    expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const dialog of await p.locator("dialog[open]").all()) {
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    if (process.env.SIGNAL_CAPTURES) await p.screenshot({ path: process.env.SIGNAL_CAPTURES + "/" + screen + "-" + width + ".png" });
  }
  if (previous) await p.setViewportSize(previous);
}

test("S08 personal nested folders, upload, reload, search, preview, download and reviewed deletion", async ({ page: p }) => {
  test.setTimeout(300000);
  await enroll(p, "Local browser");
  await p.goto("/vaults");
  await button(p, "Add Folder").click();
  await p.getByLabel("Folder name").fill("Survey");
  await button(p, "Create folder").click();
  await p.getByRole("button", { name: /Survey/ }).click();
  await p.getByLabel("Select files for vault").setInputFiles(fixture);
  await expect(p.getByRole("button", { name: /Log.txt/ })).toBeVisible();
  await p.reload();
  await button(p, "Search").click();
  await p.getByRole("searchbox").fill("log");
  await p.getByRole("dialog").getByRole("button", { name: /Survey\/Log.txt/ }).click();
  await expect(p.getByLabel("Document preview")).toHaveText(fixture.buffer.toString().trim());
  const download = p.waitForEvent("download");
  await button(p, "Download").click();
  expect(readFileSync(await (await download).path())).toEqual(fixture.buffer);
  await p.keyboard.press("Escape");
  await button(p, "Clear log").click();
  await expect(button(p, "Delete")).toBeDisabled();
  await p.getByRole("button", { name: /Survey/ }).click();
  await p.getByLabel("Select files for vault").setInputFiles({ ...fixture, name: "River.txt" });
  await expect(p.getByText("2 items")).toBeVisible();
  await inspect(p, "files");
  await button(p, "Grid view").click();
  await button(p, "Sort").click();
  await button(p, "Z–A").click();
  await expect(p.locator(".v-grid button").first()).toContainText("River");
  await button(p, "Filter").click();
  await button(p, "Image").click();
  await expect(p.getByText("0 of 2 items")).toBeVisible();
  await button(p, "Clear Image").click();
  await button(p, "Delete").click();
  await p.getByRole("checkbox", { name: /Log.txt/ }).check();
  await p.getByRole("checkbox", { name: /River.txt/ }).check();
  await inspect(p, "delete");
  await button(p, "Review 2 selected").click();
  await button(p, "Edit selection").click();
  await expect(p.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await button(p, "Review 2 selected").click();
  await button(p, "Confirm deletion").click();
  await expect(p.getByText("This folder is empty.")).toBeVisible();
  await p.reload();
  await expect(p.getByText("Empty folder")).toBeVisible();
});

async function setupProtectedVault(a: Page, b: Page) {
  await enroll(a, "Owner");
  await enroll(b, "Custodian");
  await Promise.all([a.goto("/pair"), b.goto("/pair")]);
  const [linkA, linkB] = await Promise.all([a, b].map(p => p.getByTestId("pairing-code").getAttribute("data-code")));
  for (const [p, link] of [[a, linkB], [b, linkA]] as const) {
    await p.getByTestId("pair-scan-tab").click();
    await p.getByTestId("paste-code").fill(link!);
    await button(p, "Use this code").click();
  }
  await expect(a.getByTestId("pair-sas")).toHaveText((await b.getByTestId("pair-sas").textContent())!);
  for (const p of [a, b]) {
    await p.getByTestId("confirm-pair").click();
    await expect(p.getByTestId("contact-row")).toHaveCount(1);
  }
  await a.goto("/vaults");
  await button(a, "Manage vaults").click();
  await a.getByRole("button", { name: /Create vault/ }).click();
  await a.getByLabel("Vault name").fill("Survey records");
  await expect(button(a, "Create vault")).toBeDisabled();
  await a.getByRole("checkbox", { name: "Custodian" }).check();
  await inspect(a, "create");
  await button(a, "Create vault").click();
  await expect(a.getByText(/Empty local draft/)).toBeVisible();
  await expect(button(a, "Add Files")).toBeEnabled();
  await a.getByLabel("Select files for vault").setInputFiles(fixture);
  await expect(button(a, "Request access")).toBeVisible();
  await b.goto("/vaults");
}

test("S09 independent paired custodian and requester exchange signed votes, consume once and deny", async ({ browser, page: a }) => {
  test.setTimeout(300000);
  const b = await browser.newPage({ baseURL: process.env.SEALED_E2E_APP_URL ?? "http://localhost:5173" });
  try {
    await setupProtectedVault(a, b);
    for (const decision of ["Approve", "Deny"]) {
      await button(a, "Request access").click();
      await a.getByLabel("Purpose").fill("Survey quality check");
      await button(a, "Verify and submit").click();
      await button(a, "Approve").click();
      await expect(a.getByText(/1 of 2 approvals/)).toBeVisible();
      await expect(button(a, "Open read-only")).toHaveCount(0);
      if (decision === "Approve") await b.getByRole("button", { name: /Survey records/ }).click();
      await expect(button(b, decision)).toBeVisible();
      await button(b, decision).click();
      if (decision === "Approve") {
        await expect(button(a, "Open read-only")).toBeVisible();
        await button(a, "Open read-only").click();
        await a.getByRole("button", { name: /Log.txt/ }).click();
        await expect(a.getByLabel("Document preview")).toHaveText(fixture.buffer.toString().trim());
        await expect(button(a, "Download")).toHaveCount(0);
        await expect(a.getByRole("link", { name: "Send file" })).toHaveCount(0);
        await a.reload();
        await a.getByRole("button", { name: /Survey records/ }).click();
        await expect(button(a, "Open read-only")).toHaveCount(0);
      } else {
        await expect(a.getByRole("heading", { name: /Data · Denied/ })).toBeVisible();
        await expect(button(a, "Open read-only")).toHaveCount(0);
      }
    }
  } finally { await b.close(); }
});

test("S08 independent approval for protected removal and a separate empty-vault retirement", async ({ browser, page: a }) => {
  test.setTimeout(360000);
  const b = await browser.newPage({ baseURL: process.env.SEALED_E2E_APP_URL ?? "http://localhost:5173" });
  try {
    await setupProtectedVault(a, b);
    await button(a, "Vault settings").click();
    await expect(button(a, "Retire vault")).toBeDisabled();
    await button(a, "Change files").click();
    await a.getByLabel("Remove paths, one per line").fill(fixture.name);
    await a.getByLabel("Purpose").fill("Remove the last survey file");
    await inspect(a, "protected-change");
    await button(a, "Request file changes").click();
    await button(a, "Approve").click();
    await expect(button(a, "Apply file changes")).toHaveCount(0);
    await b.getByRole("button", { name: /Survey records/ }).click();
    await expect(b.getByText(/File changes · 0 additions · 1 removal/)).toBeVisible();
    await expect(b.getByText(fixture.name)).toHaveCount(0);
    await button(b, "Approve").click();
    await button(a, "Apply file changes").click();
    await expect(a.getByRole("heading", { name: /Data · Restricted/ })).toBeVisible();

    await button(a, "Vault settings").click();
    await button(a, "Retire vault").click();
    await a.getByLabel("Purpose").fill("Close the completed survey");
    await button(a, "Request retirement").click();
    await button(a, "Approve").click();
    await expect(button(a, "Confirm retirement")).toHaveCount(0);
    await expect(b.getByText(/Permanently retire this empty vault/)).toBeVisible();
    await button(b, "Approve").click();
    await button(a, "Confirm retirement").click();
    for (const p of [a, b]) {
      await expect(p.getByRole("heading", { name: /Data · Retired/ })).toBeVisible();
      await expect(button(p, "Request access")).toHaveCount(0);
      await p.reload();
      await expect(p.getByRole("button", { name: /Survey records/ })).toHaveCount(0);
      await button(p, "Manage vaults").click();
      await p.getByRole("dialog").getByRole("button", { name: /Survey records.*Retired/ }).click();
      await expect(button(p, "History")).toBeVisible();
      await expect(button(p, "Open vault")).toHaveCount(0);
    }
  } finally { await b.close(); }
});
