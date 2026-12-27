/** Local device lab. All handoffs use the real UI. No remote deployment, test key or prompt bypass. */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = fileURLToPath(new URL(".", import.meta.url));
const fixture = readFileSync(join(here, "signal-proof.txt"));
const mode = process.argv[2] ?? "smoke";
const { SIGNAL_DEVICE: phone, SIGNAL_SECOND_DEVICE: other } = process.env;
const app = "http://localhost:5173";
const work = mkdtempSync(join(tmpdir(), "signal-maestro-"));
const artifacts = join(here, "artifacts");
const require = createRequire(new URL("../../web/package.json", import.meta.url));
let browser;

function maestro(device, args) {
  const result = spawnSync("maestro", ["--device", device, ...args], {
    encoding: "utf8", cwd: work, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    // Maestro reports may contain a pickup link. Never print driver output or upload raw traces.
    throw new Error("Maestro failed at " + (args[0] === "hierarchy" ? "inspection" : args.at(-1).split("/").pop()) +
      ". Check the installed test build, foreground app and device prompts.");
  }
  return result.stdout;
}

function flow(device, name) {
  maestro(device, ["test", "--debug-output", work, "--test-output-dir", work, join(here, name + ".yaml")]);
}

function steps(device, name, commands) {
  const path = join(work, name + ".yaml");
  writeFileSync(path, "appId: to.sealed.signaltest\n---\n" + commands, { mode: 0o600 });
  maestro(device, ["test", "--debug-output", work, "--test-output-dir", work, path]);
}

async function observe(device, regex) {
  for (let i = 0; i < 20; i++) {
    const value = regex.exec(maestro(device, ["hierarchy"]));
    if (value) return value[1];
    await sleep(500);
  }
  throw new Error("Expected transfer state did not appear on device");
}

function receive(device, code) {
  if (!/^[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{22}$/.test(code)) throw Error("Invalid pickup");
  steps(device, "receive", `- launchApp:
    permissions:
      camera: deny
- openLink: sealed:///receive?claim=1
- scrollUntilVisible:
    element:
      id: paste-code
- tapOn:
    id: paste-code
- inputText: "${code}"
- hideKeyboard
- tapOn:
    id: use-code
- extendedWaitUntil:
    visible: "Check this code with the sender"
    timeout: 60000
- assertNotVisible: "Your file is here"
`);
}

async function webSender(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto("/welcome");
  for (const id of ["create-identity", "confirm-create", "register-passkey"]) await page.getByTestId(id).click();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByTestId("finish-onboarding").click();
  await page.getByTestId("action-share").click();
  await page.getByTestId("file-input").setInputFiles({ name: "signal-proof.txt", buffer: fixture, mimeType: "text/plain" });
  await page.getByTestId("send-qr").click();
  await page.getByTestId("start-share").click();
  return (await page.getByTestId("share-code").getAttribute("data-code")).split("/c/")[1];
}

async function run() {
  if (spawnSync("maestro", ["--version"]).status !== 0) throw Error("Install Maestro and connect dedicated Signal test devices.");
  if (!phone || !["smoke", "web-native", "native-web", "native-native"].includes(mode)) throw Error("Set SIGNAL_DEVICE and select a supported mode.");
  if (mode === "native-native" && (!other || other === phone)) throw Error("Set SIGNAL_SECOND_DEVICE to a different device.");
  if (mode === "smoke") { flow(phone, "smoke"); return; }
  if (!(await fetch("http://127.0.0.1:8787/v1/health")).ok) throw Error("Start local Wrangler on 8787.");
  const web = mode.includes("web");
  if (web) browser = await require("@playwright/test").chromium.launch();
  const page = await browser?.newPage({ baseURL: app, acceptDownloads: true });
  page?.setDefaultTimeout(90000);
  const fromWeb = mode === "web-native";
  const toWeb = mode === "native-web";
  let code;
  if (fromWeb) code = await webSender(page);
  else {
    flow(phone, "enroll");
    flow(phone, "send");
    code = await observe(phone, /([A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{22})/);
  }
  const receiver = fromWeb ? phone : other;
  if (toWeb) await page.goto("/c/" + code);
  else receive(receiver, code);
  if (!fromWeb) steps(phone, "scroll", "- scrollUntilVisible:\n    element:\n      id: approve\n");
  const check = async (isWeb, id, device, prefix) => {
    const text = isWeb ? await page.getByTestId(id).innerText() :
      await observe(device, new RegExp(prefix + ":\\s*((?:\\d\\s*){6})"));
    return text.replace(/\s/g, "");
  };
  const a = await check(fromWeb, "sender-sas", phone, "Matches their screen\\?");
  const b = await check(toWeb, "receiver-sas", receiver, "Check code");
  if (!/^\d{6}$/.test(a) || a !== b) throw Error("Device check mismatch. Refusing release.");
  if (fromWeb) await page.getByTestId("approve").click();
  else steps(phone, "approve", "- tapOn:\n    id: approve\n");
  if (!toWeb) flow(receiver, "download");
  else {
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-0").click()]);
    if (file.suggestedFilename() !== "signal-proof.txt" || !readFileSync(await file.path()).equals(fixture)) throw Error("Delivered bytes differ");
  }
}

try {
  if (!["smoke", "web-native", "native-web", "native-native"].includes(mode)) throw Error("Unknown device test mode");
  rmSync(join(artifacts, mode + ".json"), { force: true });
  await run();
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, mode + ".json"), JSON.stringify({ mode, passed: true, at: new Date().toISOString() }));
  console.log(mode + " passed");
} catch (error) {
  console.error(error.message.replace(/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{22}/g, "[redacted]"));
  process.exitCode = 1;
} finally {
  await browser?.close();
  rmSync(work, { recursive: true, force: true });
}
