import { testInbox } from "./enterprise-inbox.mjs";
import assert from "node:assert/strict";
import { testReader } from "./vault-reader.mjs";
import { readFile } from "node:fs/promises";

const panel = (page) => page.locator(".vault-panel");
const button = (page, name) => panel(page).getByRole("button", { name, exact: true });

async function download(page, name) {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    button(page, name).click(),
  ]);
  const path = await file.path();
  assert.ok(path, "a local download is required");
  return path;
}

async function receive(page, path) {
  const area = panel(page);
  await area.getByLabel(/^Import vault/).setInputFiles(path);
  // Wait for the new import to finish, including durable storage.
  await area.getByText(/^Signature verified/).waitFor();
  await area.locator(".vault-controls:not([disabled])").waitFor();
}

async function approveRemote(page, request, code) {
  await receive(page, request);
  assert.equal(await panel(page).locator(".vault-review code").innerText(), code);
  const approve = button(page, "Approve request");
  assert.ok(await approve.isDisabled());
  await panel(page).getByRole("checkbox", { name: /^I verified the requester/ }).check();
  await approve.click();
  return download(page, "Download signed decision");
}

/** Five independent browser contexts, pre-enrolled with one another. */
export async function testVault(pages) {
  assert.equal(new Set(pages.map((p) => p.context())).size, 5);
  const [owner, second, third, fourth, requester] = pages;
  const data = Buffer.from("Synthetic release exercise · five independent profiles\n<img src='/never-fetch'>");
  await panel(owner).getByLabel("Vault type").selectOption("circle");
  await panel(owner).getByLabel(/^File to protect/).setInputFiles({
    name: "exercise.txt", mimeType: "text/plain", buffer: data,
  });
  for (let i = 2; i <= 5; i++) {
    await panel(owner).getByRole("checkbox", { name: new RegExp("Peer " + i + "\\b") }).check();
  }
  await panel(owner).getByLabel("Approvals required").selectOption("3");
  await button(owner, "Create vault").click();
  const vault = await download(owner, "Download signed vault");
  await Promise.all([second, third, fourth, requester].map((p) => receive(p, vault)));

  await panel(requester).getByLabel(/^Purpose/).fill("Review synthetic fixture");
  await button(requester, "Sign 30-minute request").click();
  const request = await download(requester, "Download request");
  const code = await panel(requester).locator(".vault-review code").innerText();
  const responses = await Promise.all([second, third, owner].map((page) => approveRemote(page, request, code)));
  for (let index = 0; index < responses.length; index++) {
    await receive(requester, responses[index]);
    await panel(requester).getByText((index + 1) + " / 3", { exact: true }).waitFor();
    if (index < 2) assert.equal(await button(requester, "Open and download plaintext").count(), 0);
  }
  const plaintext = await download(requester, "Open and download plaintext");
  assert.deepEqual(await readFile(plaintext), data);
  await panel(requester).getByText("Released", { exact: true }).waitFor();
  assert.equal(await button(requester, "Open and download plaintext").count(), 0);

  // The owner puts the record on hold. Renewal must preserve the hold.
  await button(owner, "Back to vault").click();
  await panel(owner).getByText("Manage legal hold").click();
  await panel(owner).getByRole("checkbox", { name: /^I have authority/ }).check();
  await button(owner, "Apply legal hold").click();
  await panel(owner).getByText("Revision 2 · Legal hold active").waitFor();
  const held = await download(owner, "Download signed vault");
  await Promise.all([second, third].map((page) => receive(page, held)));

  await panel(owner).getByLabel(/^Requested action/).selectOption("renew");
  await panel(owner).getByLabel(/^Purpose/).fill("Extend synthetic exercise");
  await button(owner, "Sign 30-minute request").click();
  const renewal = await download(owner, "Download request");
  const renewalCode = await panel(owner).locator(".vault-review code").innerText();
  await panel(owner).getByRole("checkbox", { name: /^I verified the requester/ }).check();
  await button(owner, "Approve request").click();
  await panel(owner).getByText("1 / 3", { exact: true }).waitFor();
  const votes = await Promise.all([second, third].map((page) => approveRemote(page, renewal, renewalCode)));
  for (const vote of votes) await receive(owner, vote);
  await button(owner, "Renew access").click();
  await panel(owner).getByText("Revision 3 · Legal hold active").waitFor();

  // A preservation hold survives renewal. It is not a release freeze.
  const renewed = await download(owner, "Download signed vault");
  await Promise.all([second, third].map(page => receive(page, renewed)));
  await panel(owner).getByLabel(/^Purpose/).fill("One-time text viewing");
  await button(owner, "Sign 30-minute request").click();
  const viewing = await download(owner, "Download request");
  const viewingCode = await panel(owner).locator(".vault-review code").innerText();
  for (const page of [second, third]) {
    await receive(owner, await approveRemote(page, viewing, viewingCode));
  }
  assert.equal(await button(owner, "Open in Sealed Reader").count(), 0);
  await panel(owner).getByRole("checkbox", { name: /^I verified the requester/ }).check();
  await button(owner, "Approve request").click();
  await testReader(owner, data.toString("utf8"));
}

/** A two-person Data Vault on the default profile may verify but cannot download clear files. */
export async function testDataVault(owner, peer) {
  await panel(owner).getByLabel(/^File to protect/).setInputFiles({
    name: "data.bin", mimeType: "application/octet-stream", buffer: Buffer.from([9, 4, 255]),
  });
  await panel(owner).getByRole("checkbox", { name: /Peer 2/ }).check();
  await button(owner, "Create vault").click();
  await receive(peer, await download(owner, "Download signed vault"));
  await panel(owner).getByLabel(/^Purpose/).fill("Check verify-only policy");
  await button(owner, "Sign 30-minute request").click();
  const request = await download(owner, "Download request");
  const code = await panel(owner).locator(".vault-review code").innerText();
  await testInbox(owner, code);
  const response = await approveRemote(peer, request, code);
  await receive(owner, response);
  await panel(owner).getByRole("checkbox", { name: /^I verified the requester/ }).check();
  await button(owner, "Approve request").click();
  await button(owner, "Verify and discard").waitFor();
  assert.equal(await button(owner, "Open in Sealed Reader").count(), 0);
  assert.equal(await button(owner, "Open and download plaintext").count(), 0);
  const forbidden = [];
  owner.on("download", f => forbidden.push(f.suggestedFilename()));
  await button(owner, "Verify and discard").click();
  await panel(owner).getByText(/^Verified 3 bytes/).waitFor();
  assert.deepEqual(forbidden, []);
}
