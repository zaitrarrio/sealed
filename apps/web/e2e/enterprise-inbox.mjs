import assert from "node:assert/strict";

/** Use the signed records from the Data Vault exercise on the narrow phone viewport. */
export async function testInbox(page, code) {
  const inbox = page.getByRole("navigation").getByRole("button", { name: "Inbox", exact: true });
  const detail = page.locator("#inbox-detail");
  const filter = name => page.getByRole("group", { name: "Filter inbox" }).getByRole("button", { name }).click();
  await inbox.click();
  await filter(/^Needs action/);
  await detail.getByText(code, { exact: true }).waitFor();
  await filter(/^Receipts/);
  await detail.getByRole("button", { name: "Review signed log" }).waitFor();
  assert.equal(await detail.getByRole("button", { name: "Review request" }).count(), 0);
  assert.equal(await detail.getByText(code, { exact: true }).count(), 0);
  const sequence = (await detail.locator("h2").innerText()).match(/#\d+/)?.[0];
  assert.ok(sequence);
  await detail.getByRole("button", { name: "Review signed log" }).click();
  const summary = page.locator(".review-entries details[open] summary");
  assert.ok((await summary.innerText()).startsWith(sequence + " ·"));
  await inbox.click();
  await filter(/^Vaults/);
  await detail.getByText(code, { exact: true }).waitFor();
  assert.equal(await detail.getByRole("button", { name: "Review signed log" }).count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await detail.getByRole("button", { name: "Review request" }).click();
  assert.equal(await page.locator(".vault-review code").innerText(), code);
}
