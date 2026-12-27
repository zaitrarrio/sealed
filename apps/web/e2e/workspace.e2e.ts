import { expect, test, type Page } from "@playwright/test";

const sizes = [[1360, 930], [393, 852], [320, 615], [820, 1040]] as const;
async function inspect(page: Page, screen: string) {
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), screen).toBeLessThanOrEqual(width);
    const dialog = page.locator("dialog[open]");
    if (await dialog.count()) {
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), screen).toBeLessThanOrEqual(1);
    }
    const capture = process.env.SIGNAL_CAPTURES;
    if (capture) await page.screenshot({ path: capture + "/" + screen + "-" + width + ".png", animations: "disabled" });
  }
}

test("S01 cancel setup, relaunch, dismiss menu, lock, reload and verify the passkey", async ({ page, context }) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto("/");
  const start = page.getByRole("link", { name: /Get started/ });
  await expect(start).toBeVisible();
  await inspect(page, "splash");
  await start.click();
  await page.getByTestId("create-identity").click();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("link", { name: "Cancel setup" }).click();
  await page.reload();
  await start.click();
  // Check the reduced viewport a phone keyboard can leave for long forms.
  await page.setViewportSize({ width: 320, height: 350 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByTestId("device-label").fill("Synthetic travel computer with a long name");
  await page.getByTestId("create-identity").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("create-identity")).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  if (process.env.SIGNAL_CAPTURES) await page.screenshot({ path: process.env.SIGNAL_CAPTURES + "/keyboard-320.png" });
  await page.setViewportSize({ width: 1360, height: 930 });
  await page.getByTestId("device-label").fill("Synthetic browser");
  await page.getByLabel(/Your name/).fill("Riley");
  await page.getByTestId("create-identity").click();
  await page.getByTestId("confirm-create").click();
  await page.getByTestId("register-passkey").click();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByTestId("finish-onboarding").click();
  await expect(page.getByText("Pair your first contact")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome, Riley" })).toBeVisible();
  await inspect(page, "first-home");
  const button = page.getByRole("button", { name: "Identity and devices" });
  await button.click();
  await inspect(page, "security-drawer");
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await button.click();
  await page.getByRole("button", { name: "Lock workspace" }).click();
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByText("Welcome, Riley")).toBeVisible();
  await page.goto("/send");
  await expect(page.getByRole("button", { name: "Choose files" })).toBeVisible();
  await inspect(page, "private-send");
  await page.goto("/vaults");
  await expect(page.getByRole("button", { name: "Add Folder" })).toBeVisible();
  await inspect(page, "personal");
});

test("S10 private send never opens an optical broadcast, including on reload", async ({ page }) => {
  await page.goto("/send");
  await expect(page.getByRole("link", { name: "Set up to send" })).toBeVisible();
  await inspect(page, "send-setup");
  await page.reload();
  await expect(page.getByTestId("send-direct")).toHaveCount(0);
  await expect(page.getByText("Open broadcast", { exact: true })).toHaveCount(0);
  await page.goto("/public-broadcast");
  await expect(page.getByText(/Anyone who can see this screen/)).toBeVisible();
  await expect(page.getByTestId("send-direct")).toBeDisabled();
});
