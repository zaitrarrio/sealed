/** S08/S09. The owner cannot lower a protected approval threshold using the proposed policy. */
import { expect, test, type Page } from "@playwright/test";
import { comparePairingCodes, newDevice, onboard } from "./devices";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const name = "Field archive";
const document = { name: "Field.txt", mimeType: "text/plain", buffer: Buffer.from("Synthetic field log.") };

async function approveFromInbox(page: Page, purpose: string) {
  await page.goto("/inbox");
  await page.getByRole("button", { name: /Review Field archive/ }).click();
  await page.getByRole("link", { name: "Review Field archive" }).click();
  await expect(page.getByText(purpose, { exact: false })).toBeVisible();
  await button(page, "Approve").click();
  await expect(button(page, "Approve")).toHaveCount(0);
}

test("S09 three of five controls a policy change, then two of four authorize a read after restart", async ({ browser }) => {
  test.setTimeout(480_000);
  const owner = await newDevice(browser, "Owner");
  const peers = [];
  const a = owner.page;
  a.setDefaultTimeout(45_000);
  try {
    await onboard(a, "Field owner");
    for (const label of ["North", "South", "East", "West"]) {
      const peer = await newDevice(browser, label);
      peers.push(peer);
      peer.page.setDefaultTimeout(45_000);
      await onboard(peer.page, label);
      await comparePairingCodes(a, peer.page);
      for (const [page, other] of [[a, label], [peer.page, "Field owner"]] as const) {
        await page.getByTestId("contact-name").fill(other);
        await page.getByTestId("confirm-pair").click();
        await expect(page.getByTestId("contact-row").filter({ hasText: other })).toHaveCount(1);
      }
      await peer.page.goto("about:blank");
    }
    await a.goto("/vaults");
    await button(a, "Manage vaults").click();
    await a.getByRole("button", { name: /Create vault/ }).click();
    await a.getByLabel("Vault name").fill(name);
    for (const label of ["North", "South", "East", "West"]) {
      await a.getByRole("checkbox", {name: label, exact: true}).check();
    }
    await a.getByLabel("Approvals required").selectOption("3");
    await button(a, "Create vault").click();
    await expect(a.getByText(/Empty local draft/)).toBeVisible();
    await a.getByLabel("Select files for vault").setInputFiles(document);
    await expect(a.getByText(/0 of 3 approvals · 5 custodians/)).toBeVisible();
    await button(a, "Vault settings").click();
    await button(a, "Edit approval policy and custodians").click();
    await a.getByRole("checkbox", { name: "West", exact: true }).uncheck();
    await a.getByLabel("Approvals required").selectOption("2");
    await a.getByLabel("Purpose").fill("West completed the review");
    await button(a, "Request policy change").click();
    await button(a, "Approve").click();
    await approveFromInbox(peers[0]!.page, "Change policy to 2 of 4 approvals");
    await expect(a.getByText(/2 of 3 approvals · 5 custodians/)).toBeVisible();
    await expect(button(a, "Apply policy")).toHaveCount(0);
    await approveFromInbox(peers[1]!.page, "Change policy to 2 of 4 approvals");
    await button(a, "Apply policy").click();
    await expect(a.getByText(/0 of 2 approvals · 4 custodians/)).toBeVisible();
    await a.reload();
    await a.getByRole("button", { name: /Field archive/ }).click();
    await expect(a.getByText(/0 of 2 approvals · 4 custodians/)).toBeVisible();
    await button(a, "Request access").click();
    await a.getByLabel("Purpose").fill("Check the preserved log");
    await button(a, "Verify and submit").click();
    await button(a, "Approve").click();
    await expect(button(a, "Open read-only")).toHaveCount(0);
    await approveFromInbox(peers[0]!.page, "Check the preserved log");
    await button(a, "Open read-only").click();
    await a.getByRole("button", { name: /Field.txt/ }).click();
    await expect(a.getByLabel("Document preview")).toHaveText(document.buffer.toString());
    await expect(button(a, "Download")).toHaveCount(0);
  } finally {
    await Promise.all([owner, ...peers].map(d => d.context.close()));
  }
});
