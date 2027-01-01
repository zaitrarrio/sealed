/** Signal S04/S05. The only camera fixture is a screenshot of the actual sender's QR. */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
const origin = process.env.SEALED_E2E_APP_URL ?? "http://localhost:5173";

async function sender(browser: Browser) {
  const page = await browser.newPage({baseURL: origin});
  page.setDefaultTimeout(45_000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto("/welcome");
  await page.getByTestId("device-label").fill("Test laptop");
  await page.getByTestId("create-identity").click();
  await page.getByTestId("confirm-create").click();
  await page.getByTestId("register-passkey").click();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByTestId("finish-onboarding").click();
  await expect(page.getByTestId("action-share")).toBeVisible();
  return page;
}

async function inspect(page: Page, screen: string) {
  for (const [width, height] of [[1360,930], [393,852], [320,615], [820,1040]] as const) {
    await page.setViewportSize({width, height});
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), screen).toBeLessThanOrEqual(width);
    for (const dialog of await page.locator("dialog[open]").all()) {
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), screen).toBeLessThanOrEqual(1);
    }
    const capture = process.env.SIGNAL_CAPTURES;
    if (capture) await page.screenshot({path: capture + "/" + screen + "-" + width + ".png", animations: "disabled"});
  }
}

const deviceFile = { name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("from device") };
const vaultFile = { name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("personal vault") };

async function assertDownload(page: Page, index: number, name: string, bytes: Buffer) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-" + index).click()]);
  expect(download.suggestedFilename()).toBe(name);
  const saved = await readFile(await download.path());
  expect(saved.length).toBe(bytes.length);
  expect(saved.equals(bytes)).toBe(true);
}

test("S04 device and vault files → one QR → Home scanner → same safety digits → approved bytes", async ({ browser, page }) => {
  test.setTimeout(300_000);
  page.setDefaultTimeout(45_000);
  const a = await sender(browser);
  try {
    await a.getByRole("navigation", {name: "Main"}).getByRole("link", { name: "Vaults", exact: true }).click();
    await a.getByLabel("Select files for vault").setInputFiles(vaultFile);
    await expect(a.getByRole("button", { name: /sample.txt.*14 bytes/ })).toBeVisible();
    await a.getByRole("navigation", {name: "Main"}).getByRole("link", { name: "Send", exact: true }).click();
    await expect(a.getByRole("heading", {name: "Send files"})).toBeVisible();
    await inspect(a, "send");
    await a.getByTestId("file-input").setInputFiles(deviceFile);
    await a.getByRole("button", { name: /sample.txt.*Edit/ }).click();
    await a.getByRole("dialog").getByRole("button", { name: "Choose from vault" }).click();
    await a.getByRole("checkbox", { name: /sample.txt/ }).check();
    await a.getByRole("button", { name: "Continue (1)" }).click();
    await expect(a.getByRole("dialog")).toContainText("sample (2).txt");
    await a.getByRole("button", {name: "Continue", exact: true}).click();
    await expect(a.getByTestId("send-qr")).toBeVisible();
    await inspect(a, "recipient");
    await a.getByTestId("send-qr").click();
    await expect(a.getByTestId("start-share")).toHaveText("Show QR code");
    await inspect(a, "send-review");
    await a.getByTestId("start-share").click();
    const qr = await a.getByTestId("share-code").screenshot();
    await page.goto("/");
    await page.evaluate(encoded => {
      navigator.mediaDevices.getUserMedia = async () => {
        const image = new Image();
        image.src = "data:image/png;base64," + encoded;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 640;
        const stream = canvas.captureStream(12);
        const track = stream.getVideoTracks()[0]!;
        Object.assign(window, { cameraTrack: track });
        const paint = () => {
          canvas.getContext("2d")!.drawImage(image, 0, 0, 640, 640);
          if (track.readyState === "live") requestAnimationFrame(paint);
        };
        paint();
        return stream;
      };
    }, qr.toString("base64"));
    await page.getByTestId("scan-qr").click();
    const safety = await page.getByTestId("receiver-sas").textContent();
    expect(safety).toMatch(/^\d{3} \d{3}$/);
    await expect(a.getByTestId("sender-sas")).toHaveText(safety!);
    await expect(page.getByTestId("save-0")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as {cameraTrack: MediaStreamTrack}).cameraTrack.readyState)).toBe("ended");
    await a.getByTestId("approve").click();
    await expect(page.getByTestId("claim-done")).toBeVisible();
    await assertDownload(page, 0, "sample.txt", deviceFile.buffer);
    await assertDownload(page, 1, "sample (2).txt", vaultFile.buffer);
    await expect(a.locator('[data-claim-status="downloaded"]')).toHaveCount(1);
  } finally { await a.close(); }
});

test("S05 message first, switch presentation, manual pickup, refuse, replay and cancel", async ({ browser, page }) => {
  test.setTimeout(300_000);
  page.setDefaultTimeout(45_000);
  const a = await sender(browser);
  try {
    await a.getByRole("navigation", {name: "Main"}).getByRole("link", { name: "Send", exact: true }).click();
    await a.getByTestId("file-input").setInputFiles(deviceFile);
    await a.getByTestId("send-qr").focus();
    await a.keyboard.press("ArrowRight");
    await a.getByTestId("send-message").click();
    await expect(a.getByTestId("start-share")).toHaveText("Create invitation");
    await a.getByTestId("start-share").click();
    const link = await a.getByTestId("share-link").inputValue();
    await expect(a.getByTestId("share-code")).toHaveCount(0);
    await a.getByRole("button", { name: "Show QR code", exact: true }).click();
    expect(await a.getByTestId("share-code").getAttribute("data-code") === link).toBe(true);
    await a.getByRole("button", { name: "Share by message" }).click();
    await a.getByText("Manual pickup code", { exact: true }).click();
    const code = await a.getByTestId("manual-pickup").innerText();
    await page.goto("/receive?claim=1");
    await page.getByTestId("paste-code").fill("123 456");
    await page.getByRole("button", { name: "Use this code" }).click();
    await expect(page.getByRole("alert")).toContainText("not a Sealed code");
    await page.getByTestId("paste-code").fill(code);
    await page.getByRole("button", { name: "Use this code" }).click();
    await expect(page.getByTestId("claim-waiting")).toBeVisible();
    await a.getByTestId("deny").click();
    await expect(page.getByTestId("claim-ended")).toContainText("declined");
    const replay = await browser.newPage();
    try {
      await replay.goto(link);
      await expect(replay.getByTestId("claim-ended")).toContainText("already scanned");
      await expect(replay.getByTestId("save-0")).toHaveCount(0);
    } finally { await replay.close(); }
    await a.getByTestId("stop-share").click();
    await a.getByRole("button", { name: /Continue with 1/ }).click();
    await a.getByTestId("send-qr").click();
    await a.getByTestId("start-share").click();
    const next = await a.getByTestId("share-code").getAttribute("data-code");
    await a.getByTestId("stop-share").click();
    await expect(a).toHaveURL(/\/send$/);
    await page.goto(next!);
    await expect(page.getByTestId("claim-ended")).toBeVisible();
    await expect(page.getByTestId("save-0")).toHaveCount(0);
  } finally { await a.close(); }
});

test("S07 Sent archives, restores after reload and shows expiry on focus", async ({ browser }) => {
  const a = await sender(browser);
  try {
    await a.goto("/send");
    await a.getByTestId("file-input").setInputFiles(deviceFile);
    await a.getByTestId("send-qr").click();
    await a.getByTestId("start-share").click();
    await expect(a.getByTestId("share-code")).toBeVisible();
    await a.goto("/inbox");
    const sent = a.getByRole("button", { name: "Sent", exact: true });
    await sent.click();
    await expect(a.getByTestId("delivery-history")).toContainText("queued");
    await expect(a.getByText(/Availability deadline/)).toBeVisible();
    await a.getByRole("button", { name: "Archive delivery" }).click();
    await expect(a.getByTestId("delivery-history")).toHaveCount(0);
    await a.reload();
    await a.getByRole("button", { name: "Archive", exact: true }).click();
    await a.getByLabel("Search Inbox").fill("sent");
    await expect(a.getByTestId("delivery-history")).toContainText("queued");
    await expect(a.getByRole("button", { name: "Open local copy" })).toHaveCount(0);
    await a.getByRole("button", { name: "Move to Sent" }).click();
    await expect(a.getByTestId("delivery-history")).toHaveCount(0);
    await sent.click();
    await expect(a.getByTestId("delivery-history")).toContainText("queued");
    // Advance only the browser past the one-day Direct deadline.
    await a.clock.setFixedTime(new Date(Date.now() + 25 * 3600000));
    await a.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(a.getByTestId("delivery-history")).toContainText("expired");
  } finally { await a.context().close(); }
});
