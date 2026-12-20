/**
 * SEALED_PREVIEW_URL=https://<preview-origin> node e2e/card-exchange.mjs
 * Uses fresh browser profiles and the deployed public-card endpoint. Only the
 * camera is simulated, using a screenshot of the QR printed by the other tab.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

assert.ok(process.env.SEALED_PREVIEW_URL, "Provide SEALED_PREVIEW_URL");
const site = new URL(process.env.SEALED_PREVIEW_URL);
const local = ["localhost", "127.0.0.1", "[::1]"].includes(site.hostname);
assert.ok(site.protocol === "https:" || (local && site.protocol === "http:"));
assert.ok(!site.username && !site.password && !site.search && !site.hash);
const entry = site.origin + "/enterprise/devices";
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  proxy: !local && process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined,
  args: ["--disable-dev-shm-usage", "--disable-gpu"],
});
const button = (p, name) => p.getByRole("button", { name, exact: true });
const click = (p, name) => button(p, name).click();
const cardResponse = (p, method) => p.waitForResponse(response => {
  const { origin, pathname } = new URL(response.url());
  return origin === site.origin && (pathname === "/cards" || pathname.startsWith("/cards/")) &&
    response.request().method() === method;
});
const errors = [];
async function create(width, url = entry) {
  const p = await browser.newPage({ viewport: { width, height: 900 } });
  p.setDefaultTimeout(25_000);
  p.on("pageerror", e => errors.push(e.name));
  p.on("response", response => {
    const { pathname } = new URL(response.url());
    if (pathname === "/cards" || pathname.startsWith("/cards/")) {
      console.log("Public card", response.request().method(), response.status());
      if (!response.ok() || !response.headers()["cache-control"]?.includes("no-store")) errors.push("Card response");
    }
  });
  await p.goto(url);
  const pass = randomBytes(18).toString("hex");
  await p.getByLabel("Passphrase", { exact: true }).fill(pass);
  await p.getByLabel("Confirm passphrase").fill(pass);
  await click(p, "Create workspace");
  await p.getByTestId("my-id").waitFor();
  if (process.env.EXPECT_REV) {
    const footer = await p.locator("footer").innerText();
    assert.ok(footer.includes(process.env.EXPECT_REV.slice(0, 10)), "Unexpected build");
  }
  return p;
}

async function publish(p) {
  await click(p, "Show card QR");
  const [response] = await Promise.all([cardResponse(p, "POST"), click(p, "Create temporary QR")]);
  assert.equal(response.status(), 201);
  const proof = response.request().postDataJSON();
  assert.deepEqual(Object.keys(proof).sort(), ["device", "issued", "signature"]);
  assert.deepEqual(Object.keys(proof.device).sort(), ["agreement", "id", "kem", "signing", "version"]);
  const { id, expires } = await response.json();
  assert.ok(/^[a-zA-Z0-9_-]{32}$/.test(id) && expires > Date.now() && expires <= proof.issued + 900_000);
  const qr = p.getByTestId("workspace-card-qr");
  const link = await qr.getAttribute("data-code");
  assert.ok(link === entry + "#card=" + id);
  await qr.evaluate(el => el.scrollIntoView({ block: "center" }));
  const pixels = (await qr.screenshot()).toString("base64");
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await click(p, "Close");
  return { link, pixels, fingerprint: proof.device.id };
}

async function scan(p, pixels) {
  await p.evaluate(async png => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 512;
    const ctx = canvas.getContext("2d");
    const draw = () => {
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, 512, 512);
      ctx.drawImage(image, 64, 64, 384, 384);
    };
    draw();
    const stream = canvas.captureStream(10);
    const timer = setInterval(() => {
      if (stream.active) draw();
      else { clearInterval(timer); image.close(); }
    }, 70);
    navigator.mediaDevices.getUserMedia = async () => stream;
    window.cameraStopped = () => stream.getVideoTracks().every(track => track.readyState === "ended");
  }, pixels);
  await click(p, "Scan or paste QR");
  const [response] = await Promise.all([cardResponse(p, "GET"), click(p, "Start camera")]);
  assert.equal(response.status(), 200);
  await p.waitForFunction(() => window.cameraStopped());
}

async function enroll(p, name, fingerprint) {
  await p.getByText(fingerprint, { exact: true }).waitFor();
  await p.getByLabel("Device name").fill(name);
  assert.ok(await button(p, "Verify device").isDisabled());
  await p.getByRole("checkbox").check();
  await click(p, "Verify device");
  await p.getByText(name, { exact: true }).waitFor();
}

try {
  const sender = await create(1280);
  const a = await publish(sender);
  const receiver = await create(390, a.link);
  const field = receiver.getByLabel("Device card link");
  await field.waitFor();
  assert.ok(await field.inputValue() === a.link && receiver.url() === entry, "Card link was not consumed after unlock");
  const [response] = await Promise.all([cardResponse(receiver, "GET"), click(receiver, "Review linked card")]);
  assert.equal(response.status(), 200);
  await enroll(receiver, "Test desktop", a.fingerprint);
  const b = await publish(receiver);
  await scan(sender, b.pixels);
  await enroll(sender, "Test phone", b.fingerprint);
  await click(sender, "Send file");
  assert.equal(await sender.getByLabel("Send to").inputValue(), b.fingerprint);
  assert.equal(await sender.getByRole("checkbox").isChecked(), false);
  await click(sender, "Devices");
  await click(sender, "Revoke");
  await click(sender, "Confirm revocation");
  await click(sender, "View flagged devices");
  const [download] = await Promise.all([sender.waitForEvent("download"), click(sender, "Export inventory")]);
  const report = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(report.filter, "attention");
  assert.equal(report.devices.length, 1);
  assert.equal(report.devices[0].state, "revoked");
  assert.ok(!JSON.stringify(report).includes("Test phone"));
  await click(sender, "Scan or paste QR");
  await sender.getByLabel("Device card link").fill(b.link);
  await click(sender, "Review linked card");
  assert.match(await sender.getByRole("alert").innerText(), /Revoked keys/);
  assert.deepEqual(errors, []);
  console.log("Passed live public cards, QR scan, link after unlock, recipient selection, revocation, inventory and replay refusal.");
} finally {
  await browser.close();
}
