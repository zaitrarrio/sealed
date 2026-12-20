import assert from "node:assert/strict";

/** An explicit read must use a fresh approval and must never silently save bytes. */
export async function testReader(page, text) {
  const downloads = [];
  const capture = download => downloads.push(download.suggestedFilename());
  page.on("download", capture);
  try {
    const button = page.getByRole("button", { name: "Open in Sealed Reader", exact: true });
    await button.click();
    const area = page.getByRole("region", { name: "Sealed Reader" });
    await area.waitFor();
    const pre = area.locator("pre");
    assert.equal(await pre.textContent(), text);
    assert.equal(await pre.locator("*").count(), 0);
    assert.equal(await page.evaluate(() => document.body.scrollWidth > innerWidth), false);
    await page.keyboard.press("Escape");
    await area.waitFor({ state: "detached" });
    await page.getByText("Released", { exact: true }).waitFor();
    assert.equal(await button.count(), 0);
    assert.equal((await page.locator("body").innerText()).includes(text), false);
    assert.deepEqual(downloads, []);
  } finally {
    page.off("download", capture);
  }
}
