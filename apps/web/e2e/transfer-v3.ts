import { expect, test } from "@playwright/test";

test.describe("Transfer workspace", () => {
  test("keeps pairing in view and routes each direction and method to the right action", async ({ page }) => {
    await page.goto("/transfers");
    const receive = page.getByRole("tab", { name: "Receive" });
    const send = page.getByRole("tab", { name: "Send" });
    await expect(receive).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("action-receive")).toHaveAttribute("href", "/offline/receive");
    for (const [width, height] of [[390, 844], [320, 640], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready);
      const pair = page.getByTestId("pair-contact");
      await expect(pair).toBeInViewport({ ratio: 1 });
      await expect.poll(() => pair.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })).toBe(true);
    }
    await receive.press("ArrowRight");
    await expect(send).toBeFocused();
    await expect(send).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("file-input").setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("sample") });
    await page.getByText("Sound", { exact: true }).click();
    await expect(page.getByTestId("action-share")).toHaveAttribute("href", "/acoustic/send");
    await expect(page.locator("summary", { hasText: "example.txt" })).toBeVisible();
    await send.press("ArrowLeft");
    await expect(receive).toBeFocused();
    await expect(page.getByTestId("action-receive")).toHaveAttribute("href", "/acoustic/receive");
    await page.getByText(/^(Offline )?Packet$/).click();
    await expect(page.getByRole("link", { name: "Import offline packet" })).toHaveAttribute("href", "/enterprise?direction=receive");
    await send.click();
    await expect(page.getByRole("link", { name: "Prepare offline packet" })).toHaveAttribute("href", "/enterprise?direction=send");
    await expect(page.getByTestId("file-input")).toHaveCount(0);
    await page.getByText("Optical", { exact: true }).click();
    await expect(page.getByTestId("action-share")).toHaveAttribute("href", "/offline/send");
    await expect(page.locator("summary", { hasText: "example.txt" })).toBeVisible();
  });

  test("issues fresh optical and sound codes without starting capture", async ({ page }) => {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        document.documentElement.dataset.permissionRequested = "true";
        throw new DOMException("Blocked", "NotAllowedError");
      };
    });
    for (const [route, selector, renew] of [
      ["/offline/receive", "reverse-key-code", "replace-receiver-code"],
      ["/acoustic/receive", "sound-key-code", "new-sound-code"],
    ] as const) {
      await page.goto(route);
      const qr = page.getByTestId(selector);
      await expect(qr).toBeVisible();
      const original = await qr.getAttribute("data-code");
      expect(original).toContain("/k#");
      await page.getByTestId(renew).click();
      await expect(qr).toHaveAttribute("data-code", /\/k#/);
      await expect(qr).not.toHaveAttribute("data-code", original!);
      await page.getByText("Can’t scan? Show the link").click();
      await expect(page.getByLabel("Receiver link")).toHaveValue((await qr.getAttribute("data-code"))!);
      await expect(page.locator("html")).not.toHaveAttribute("data-permission-requested", "true");
    }
    await page.getByTestId("acoustic-listen").click();
    await expect(page.getByRole("alert")).toContainText("Microphone access is blocked");
    await page.getByRole("link", { name: "Listen to a public broadcast" }).click();
    await expect(page.getByTestId("sound-key-code")).toHaveCount(0);
    await expect(page.getByTestId("acoustic-listen")).toHaveText("Listen to public tones");
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});
