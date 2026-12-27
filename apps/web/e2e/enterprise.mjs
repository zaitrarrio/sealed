import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { preview } from "vite";
import { testDataVault, testVault } from "./enterprise-vault.mjs";

const server = await preview({ configFile: false, preview: { host: "127.0.0.1", port: 0 } });
const base = "http://127.0.0.1:" + server.httpServer.address().port;
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] } : {});
const pass = "synthetic evaluation only";
const button = (p, name) => p.getByRole("button", { name, exact: true });
const click = (p, name) => button(p, name).click();
const fixture = Buffer.from([1, 2, 0, 255, 71, 97, 112]);
const pages = [];
const errors = [];
const mode = process.argv[2] ?? "export";

async function download(page, name) {
  const [file] = await Promise.all([page.waitForEvent("download"), click(page, name)]);
  return file.path();
}

async function create(path, index) {
  const page = await browser.newPage({ viewport: index === 0 ? { width: 390, height: 844 } : { width: 1280, height: 860 } });
  pages.push(page);
  page.on("pageerror", err => errors.push(err.message));
  page.on("request", req => { if (!req.url().startsWith(base + "/") && !req.url().startsWith("blob:")) errors.push(req.url()); });
  page.setDefaultTimeout(15000);
  await page.goto(base + path);
  await page.locator("#root[data-profile=sealed-managed-v1]").waitFor();
  if (mode === "hardware") {
    await page.getByText("Device blocked").waitFor();
    assert.equal(await page.locator("input").count(), 0);
    return;
  }
  await page.getByLabel("Passphrase", { exact: true }).fill(pass);
  await page.getByLabel("Confirm passphrase").fill(pass);
  await click(page, "Create workspace");
  await click(page, "Devices");
  const id = await page.getByTestId("my-id").innerText();
  const file = await download(page, "Save my card");
  assert.equal(JSON.parse(await readFile(file, "utf8")).device.id, id);
  return { page, id, file };
}

async function exercise() {
  const paths = ["/send", "/public-broadcast", "/acoustic/broadcast", "/share", "/inbox", "/"];
  const peers = await Promise.all(paths.slice(0, mode === "export" ? 5 : 2).map(create));
  if (mode === "hardware") return;
  await Promise.all(peers.map(async ({ page, id }) => {
    for (const [i, peer] of peers.entries()) {
      if (id === peer.id) continue;
      await page.getByLabel("Import device card").setInputFiles(peer.file);
      const name = "Peer " + (i + 1);
      await page.getByText(peer.id, { exact: true }).waitFor();
      await page.getByLabel("Device name").fill(name);
      await page.getByRole("checkbox").check();
      await click(page, "Verify device");
      await page.getByText(name, { exact: true }).waitFor();
    }
    await click(page, "Transfer");
  }));
  const [sender, receiver, other] = peers.map(p => p.page);
  const send = async () => {
    await click(sender, "Send");
    await sender.getByLabel("Send to").selectOption(peers[1].id);
    await sender.getByLabel(/^File ·/).setInputFiles({ name: "test.txt", mimeType: "text/plain", buffer: fixture });
    assert.ok(await button(sender, "Seal for Peer 2").isDisabled());
    await sender.getByRole("checkbox").check();
    return download(sender, "Seal for Peer 2");
  };
  const load = (page, file) => page.getByLabel("Delivery package").setInputFiles(file);
  const first = await send();
  if (other) {
    await load(other, first);
    await other.getByRole("alert").waitFor();
  }
  await load(receiver, first);
  await click(receiver, "Decline");
  await click(receiver, "New session");
  await load(receiver, first);
  await receiver.getByRole("alert").waitFor();
  const second = await send();
  await load(receiver, second);
  assert.equal(await sender.locator(".big-code").innerText(), await receiver.locator(".big-code").innerText());
  await receiver.getByRole("checkbox").check();
  if (mode === "export") {
    const clear = await download(receiver, "Verify and save");
    assert.deepEqual(await readFile(clear), fixture);
  } else {
    const unexpected = f => errors.push("Unexpected download " + f.suggestedFilename());
    receiver.on("download", unexpected);
    await click(receiver, "Verify and discard");
    await receiver.getByText(/discarded after verification/).waitFor();
    receiver.off("download", unexpected);
  }
  await click(receiver, "Lock");
  await receiver.reload();
  await receiver.getByLabel("Passphrase", { exact: true }).fill(pass);
  await click(receiver, "Unlock workspace");
  await load(receiver, second);
  await receiver.getByRole("alert").waitFor();
  await click(receiver, "Review");
  const receipt = await download(receiver, "Save receipt");
  const head = await receiver.getByLabel(/Checkpoint for decision/).inputValue();
  await click(sender, "Review");
  await click(sender, "Verify receipt");
  await sender.getByLabel("Enrolled signer").selectOption(peers[1].id);
  await sender.getByLabel("Expected checkpoint").fill(head);
  await sender.getByLabel(/^Receipt file/).setInputFiles(receipt);
  await click(sender, "Check receipt");
  await sender.getByText("Receipt verified").waitFor();
  await click(receiver, "Paired trials");
  for (let i = 0; i < 2; i++) {
    await receiver.locator("[name=result]").selectOption(i ? "completed" : "failed");
    const values = { elapsedMs: i ? 62000 : 132000, retries: i ? 0 : 1, interventions: 1,
      copies: i ? 1 : 2, staffMinutes: i ? 1.1 : 2.2, supportMinutes: 1 };
    for (const [name, value] of Object.entries(values)) {
      await receiver.locator("[name=" + name + "]").fill(String(value));
    }
    await click(receiver, "Save attempt");
    await receiver.getByText(i ? "Pair complete." : "Attempt saved. Record the other method for this pair.").waitFor();
  }
  await receiver.getByLabel("Staff USD/hour").fill("60");
  await receiver.getByLabel("Support USD/hour").fill("80");
  await receiver.getByLabel("Recommendation").selectOption("repeat");
  const report = JSON.parse(await readFile(await download(receiver, "Save report as JSON"), "utf8"));
  assert.equal(report.comparison.pairs, 1);
  assert.equal(report.comparison.baseline.completed, 0);
  assert.equal(report.comparison.sealed.completed, 1);
  assert.equal(report.pilot, "on hold");
  await click(receiver, "Evidence");
  await receiver.getByText("Pilot on hold").waitFor();
  await Promise.all(peers.map(({ page }) => click(page, "Vaults")));
  if (mode === "export") await testVault(peers.map(p => p.page));
  else await testDataVault(sender, receiver);
  await click(sender, "Devices");
  const row = sender.locator(".line").filter({ hasText: "Peer 2" });
  await row.getByText("Revoke", { exact: true }).click();
  await click(sender, "Confirm revocation");
  await row.getByText(/Revoked/).waitFor();
  await click(sender, "Transfer");
  await click(sender, "Send");
  assert.equal(await sender.locator("option").filter({ hasText: "Peer 2" }).count(), 0);
  assert.equal(await sender.evaluate(() => document.body.scrollWidth > innerWidth), false);
}

try {
  await exercise();
  assert.deepEqual(errors, []);
  console.log("Passed managed profile", mode);
} catch (e) {
  console.error(errors);
  for (const page of pages) console.error((await page.locator("body").innerText()).slice(-750));
  throw e;
} finally {
  await browser.close();
  await server.close();
}
