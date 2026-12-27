#!/usr/bin/env node
/**
 * Runs the web end-to-end suite against a real relay:
 *   1. applies D1 migrations to a fresh local state directory and starts `wrangler dev --env dev` on :8787,
 *   2. starts the Vite dev server on :5173 (override hosted dev URLs and the WebAuthn RP for the local browser),
 *   3. runs Playwright, then stops both servers.
 * The --built suite serves optimized assets on :5175 with a separate disposable relay on :8789.
 * Set SEALED_E2E_RELAY_URL / SEALED_E2E_APP_URL to use servers you started yourself.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, "..");
const relayDir = resolve(web, "../../services/relay");
const RELAY = process.env.SEALED_E2E_RELAY_URL ?? "";
const APP = process.env.SEALED_E2E_APP_URL ?? "";
const children = [];

function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: "inherit", ...opts });
    p.on("exit", (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(" ")} exited ${code}`))));
  });
}

function start(name, cmd, args, opts) {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
  const tag = (d) => process.stderr.write(`[${name}] ${d}`);
  if (process.env.SEALED_E2E_VERBOSE) {
    p.stdout.on("data", tag);
    p.stderr.on("data", tag);
  } else {
    p.stdout.resume();
    p.stderr.on("data", (d) => /error/i.test(String(d)) && tag(d));
  }
  children.push(p);
  return p;
}

async function waitFor(url, ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${url}`);
}

function stopAll() {
  for (const p of children) {
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

process.on("SIGINT", () => {
  stopAll();
  process.exit(130);
});

let state = null;
let code = 1;
try {
  const built = process.argv[2] === "--built";
  if (built && (APP || RELAY)) throw new Error("The optimized suite requires its own local app and relay.");
  const relayPort = built ? "8789" : "8787";
  const webPort = built ? "5175" : "5173";
  const relayUrl = RELAY || `http://127.0.0.1:${relayPort}`;
  const appUrl = APP || `http://localhost:${webPort}`;
  if (!RELAY) {
    state = mkdtempSync(join(tmpdir(), "sealed-e2e-"));
    await run("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "sealed-meta-dev", "--local", "--env", "dev", "--persist-to", state], { cwd: relayDir });
    // The dev config also targets a hosted deployment. Keep credentials, challenges
    // and live event sockets on the same local test boundary as the two browsers.
    start("relay", "pnpm", ["exec", "wrangler", "dev", "--env", "dev", "--port", relayPort, "--ip", "127.0.0.1", "--persist-to", state, "--var", `ALLOWED_ORIGINS:${appUrl}`, "--var", `WEBAUTHN_ORIGIN:${appUrl}`,
      "--var", `WEBAUTHN_RP_ID:${new URL(appUrl).hostname}`, "--var", `PUBLIC_URL:${relayUrl}`], { cwd: relayDir });
  }
  if (!APP) {
    const env = { ...process.env, VITE_RELAY_URL: relayUrl, VITE_PUBLIC_ORIGIN: appUrl };
    const args = ["exec", "vite"];
    if (built) {
      // Keep this build outside dist so running it cannot replace release assets.
      const output = join(state, "web");
      const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: web, encoding: "utf8" }).trim();
      Object.assign(env, { VITE_GIT_SHA: sha, VITE_SEALED_BUILD: sha, VITE_ACCEPTED_CODE_ORIGINS: appUrl });
      await run("pnpm", [...args, "build", "--outDir", output], { cwd: web, env });
      args.push("preview", "--outDir", output);
    }
    start("vite", "pnpm", [...args, "--host", "localhost", "--port", webPort, "--strictPort"], { cwd: web, env });
  }
  await waitFor(`${relayUrl}/v1/health`);
  await waitFor(appUrl);
  if (process.argv[2] === "--devices") {
    if (appUrl !== "http://localhost:5173" || relayUrl !== "http://127.0.0.1:8787") {
      throw new Error("Use the local lab endpoints for device tests.");
    }
    const modes = process.argv.slice(3);
    for (const mode of modes.length ? modes : ["smoke", "web-native", "native-web", "native-native"]) {
      await run(process.execPath, [resolve(web, "../mobile/e2e/run.mjs"), mode]);
    }
  } else await run("pnpm", ["exec", "playwright", "test", "-c", "e2e/playwright.config.ts", ...process.argv.slice(built ? 3 : 2)], {
    cwd: web,
    env: { ...process.env, SEALED_E2E_RELAY_URL: relayUrl, SEALED_E2E_APP_URL: appUrl },
  });
  code = 0;
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
} finally {
  stopAll();
  if (state) rmSync(state, { recursive: true, force: true });
}
process.exit(code);
