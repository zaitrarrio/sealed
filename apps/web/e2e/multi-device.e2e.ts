/** S06. Real local identity chains, signed key associations and independently acknowledged mailboxes. */
import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { comparePairingCodes, newDevice, onboard, saveDownload } from "./devices";

async function saveContact(page: Page, name: string) {
  await page.getByTestId("contact-name").fill(name);
  await page.getByTestId("confirm-pair").click();
  await expect(page.getByTestId("contact-row")).toContainText(name);
}

async function enterCode(page: Page, code: string) {
  await page.getByTestId("paste-code").fill(code);
  await page.getByRole("button", { name: "Use this code" }).click();
}

async function link(existing: Page, next: Page) {
  await next.goto("/welcome");
  await next.getByTestId("device-label").fill("Travel laptop");
  await next.getByRole("button", { name: "Add this browser to my identity" }).click();
  const code = await next.getByTestId("add-device-code").getAttribute("data-code");
  const digits = (await next.getByTestId("add-device-sas").innerText()).trim();
  expect(digits).toMatch(/^\d{3} \d{3}$/);
  await existing.goto("/devices/add");
  await enterCode(existing, code!);
  await expect(existing.getByTestId("add-device-confirm-sas")).toHaveText(digits);
  await existing.getByTestId("approve-device").click();
  const join = await existing.getByTestId("join-pairing-code").getAttribute("data-code");
  await next.getByTestId("join-approved").click();
  await enterCode(next, join!);
  await next.getByTestId("register-passkey").click();
  await next.getByRole("button", { name: "Skip for now" }).click();
  await next.getByTestId("finish-onboarding").click();
  await expect(next.getByTestId("action-share")).toBeVisible();
  await next.goto("/devices");
  await expect(next.getByTestId("device-row")).toHaveCount(2);
}

async function queue(sender: Page, buffer: Buffer) {
  await sender.goto("/send");
  await sender.getByTestId("file-input").setInputFiles({name: "proof.bin", mimeType: "application/octet-stream", buffer});
  await sender.getByRole("button", { name: /Bob/ }).click();
  await sender.getByRole("radio", { name: /^Inbox/ }).check();
  await sender.getByTestId("send-contact").click();
  await expect(sender.getByTestId("send-contact-done")).toContainText("in Inbox");
  await expect(sender.getByTestId("share-code")).toHaveCount(0);
}

async function consume(page: Page, bytes: Buffer, own = false) {
  await page.goto("/inbox");
  await expect(page.getByTestId("inbox-item")).toHaveCount(1);
  await expect(page.getByTestId("inbox-item")).toContainText(own ? "You, from another device" : "Alice");
  await page.getByTestId("open-inbox-item").click();
  await expect(page.getByTestId("inbox-opened")).toBeVisible();
  expect((await saveDownload(page, "save-0")).equals(bytes)).toBe(true);
  await expect(page.getByRole("button", { name: "Archive delivery" }).first()).toBeEnabled();
  if (own) await expect(page.getByRole("link", { name: "Reply" })).toHaveCount(0);
  await page.reload();
  if (own) await expect(page.getByTestId("delivery-history")).toContainText("You, from another device");
  await expect(page.getByTestId("inbox-item")).toHaveCount(0);
  await expect(page.getByTestId("inbox-opened")).toHaveCount(0);
}

test("S06 stored send reaches both linked devices independently and excludes the revoked device", async ({ browser }) => {
  test.setTimeout(300_000);
  const devices = await Promise.all(["Alice", "Bob", "Bob's laptop", "Alice's laptop"].map(name => newDevice(browser, name)));
  const [sender, original, added, sibling] = devices.map(d => d.page) as [Page, Page, Page, Page];
  for (const device of devices) device.page.setDefaultTimeout(40_000);
  try {
    await onboard(sender, "Alice phone");
    await link(sender, sibling);
    await sibling.goto("about:blank");
    await onboard(original, "Bob phone");
    await comparePairingCodes(sender, original);
    await saveContact(sender, "Bob");
    await saveContact(original, "Alice");
    await link(original, added);
    // The new device verifies Alice locally. Preserve Alice's original pin and cached chain.
    await comparePairingCodes(sender, added);
    await saveContact(added, "Alice");
    await original.goto("about:blank");
    await added.goto("about:blank");
    const first = randomBytes(350_000);
    await queue(sender, first);
    await sender.goto("/contacts");
    const search = sender.getByLabel("Search contacts");
    await search.fill("travel LAPTOP");
    await expect(sender.getByTestId("contact-row")).toContainText("Bob");
    await search.fill("nonexistent device");
    await expect(sender.getByTestId("contact-row")).toHaveCount(0);
    await consume(original, first);
    // Only bring this device online after the first device acknowledged and reloaded.
    await consume(added, first);
    await consume(sibling, first, true);
    await sibling.goto("about:blank");

    await original.goto("/devices");
    const row = original.getByTestId("device-row").filter({ hasText: "Travel laptop" });
    await row.getByRole("button", { name: "Revoke" }).click();
    await row.getByRole("button", { name: "Confirm revocation" }).click();
    await expect(row).toContainText("Revoked");
    await original.goto("about:blank");
    const second = randomBytes(4096);
    await queue(sender, second);
    await sender.goto("/contacts");
    await expect(sender.getByTestId("contact-row")).toContainText("Bob");
    await sender.getByLabel("Search contacts").fill("Travel laptop");
    await expect(sender.getByTestId("contact-row")).toHaveCount(0);
    await consume(original, second);
    await added.goto("/inbox");
    await expect(added.getByRole("heading", { name: "Device access revoked" })).toBeVisible();
    await expect(added.getByTestId("open-inbox-item")).toHaveCount(0);
  } finally {
    await Promise.all(devices.map(d => d.context.close()));
  }
});
