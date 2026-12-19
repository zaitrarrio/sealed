import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { handler } from "./serve.mjs";
import { loadRelease, manifest, signBuild, snapshot, verifyBuild } from "./release.mjs";

const keys = () => generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "sealed-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const dist = join(root, "dist");
  mkdirSync(join(cwd, "packages/core"), { recursive: true });
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.28.0" }));
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "fixture");
  writeFileSync(join(cwd, "packages/core/package.json"), JSON.stringify({ dependencies: {
    "@noble/post-quantum": "0.7.1", "@noble/ciphers": "2.4.0", "@noble/curves": "2.4.0",
    "@noble/hashes": "2.4.0", "shamir-secret-sharing": "0.0.4",
  } }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const rev = git("rev-parse", "HEAD");
  writeFileSync(join(dist, "index.html"), "<main>fixture</main>");
  writeFileSync(join(dist, "assets/app.js"), "/* sealed-managed-v1 " + rev + " */");
  return { root, cwd, dist, rev };
}

test("deterministic clean release, signed and verified in separate processes", (t) => {
  const { root, cwd, dist, rev } = fixture(t);
  const { privateKey, publicKey } = keys();
  const cli = fileURLToPath(new URL("./release.mjs", import.meta.url));
  const raw = execFileSync(process.execPath, [cli, "manifest", dist], { cwd });
  assert.deepEqual(raw, manifest(dist, cwd));
  const signed = join(root, "manifest.json");
  const sig = join(root, "manifest.sig");
  const pin = join(root, "release.pub");
  writeFileSync(signed, raw);
  writeFileSync(sig, execFileSync(process.execPath, [cli, "sign", dist, signed, rev], { input: privateKey }));
  writeFileSync(pin, publicKey);
  const offline = execFileSync(process.execPath, [cli, "verify", dist, signed, rev, sig, pin], { encoding: "utf8" });
  assert.match(offline, /Verified 2 managed assets/);
  assert.equal(readFileSync(sig).length, 64);
});

test("verification rejects a stale release, wrong authority, altered manifest, changed or extra asset", (t) => {
  const { cwd, dist, rev } = fixture(t);
  const { privateKey, publicKey } = keys();
  const raw = manifest(dist, cwd);
  const sig = signBuild(snapshot(dist), raw, rev, privateKey);
  const verify = (r = rev, bytes = raw, pin = publicKey) => verifyBuild(snapshot(dist), bytes, r, sig, pin);
  verify();
  assert.throws(() => verify("0".repeat(40)), /revision/);
  assert.throws(() => verify(rev, raw, keys().publicKey), /signature/);
  assert.throws(() => verify(rev, Buffer.concat([raw, Buffer.from(" ")])), /signature/);
  writeFileSync(join(dist, "index.html"), "different");
  assert.throws(() => verify(), /digest/);
  writeFileSync(join(dist, "index.html"), "<main>fixture</main>");
  verify();
  writeFileSync(join(dist, "extra.js"), "extra");
  assert.throws(() => verify(), /artifact/);
});

test("refuse unreviewed tree, symlink, source map or missing managed build marker", (t) => {
  const { cwd, dist, rev } = fixture(t);
  writeFileSync(join(cwd, "untracked"), "new");
  assert.throws(() => manifest(dist, cwd), /dirty/);
  rmSync(join(cwd, "untracked"));
  symlinkSync(join(cwd, "package.json"), join(dist, "link"));
  assert.throws(() => manifest(dist, cwd), /symlink/);
  rmSync(join(dist, "link"));
  writeFileSync(join(dist, "assets/app.js.map"), "{}");
  assert.throws(() => manifest(dist, cwd), /unexpected/);
  rmSync(join(dist, "assets/app.js.map"));
  writeFileSync(join(dist, "assets/app.js"), rev);
  assert.throws(() => manifest(dist, cwd), /managed marker/);
});

test("ingress serves only the managed SPA and local assets, denies uploads and forbids network connections", async (t) => {
  const { dist } = fixture(t);
  const server = createServer(handler(snapshot(dist)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const get = (path, method = "GET", host = "127.0.0.1:7080") => new Promise((resolve, reject) => {
    const req = request({ path, method, host: "127.0.0.1", port: server.address().port, headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res);
    });
    req.on("error", reject);
    req.end();
  });
  for (const p of ["/", "/enterprise", "/enterprise/", "/assets/app.js"]) {
    const res = await get(p);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-security-policy"], /connect-src 'none'/);
    assert.equal(res.headers["cache-control"], "no-store");
  }
  for (const p of ["/v1/transfers", "/assets/../index.html", "/send", "/offline/send", "/?secret=1"]) {
    assert.equal((await get(p)).statusCode, 404);
  }
  assert.equal((await get("/", "POST")).statusCode, 405);
  assert.equal((await get("/", "GET", "example.invalid")).statusCode, 421);
});

test("global request budget recovers without retaining identities", () => {
  let time = 0;
  const serve = handler(new Map([["/index.html", Buffer.from("ok")]]), () => time);
  const run = () => {
    let status;
    serve({ method: "GET", url: "/", headers: { host: "127.0.0.1:7080" } }, {
      writeHead(code) { status = code; }, end() {},
    });
    return status;
  };
  for (let i = 0; i < 300; i++) assert.equal(run(), 200);
  assert.equal(run(), 429);
  time += 1000;
  assert.equal(run(), 200);
});

test("restore a signed backup after damage, reject unapproved rollback, preserve running bytes", (t) => {
  const { root, cwd, dist, rev } = fixture(t);
  const { privateKey, publicKey } = keys();
  const raw = manifest(dist, cwd);
  const signed = join(root, "manifest.json");
  const signature = join(root, "manifest.sig");
  const backup = join(root, "backup");
  const pin = join(root, "release.pub");
  writeFileSync(signed, raw);
  writeFileSync(signature, signBuild(snapshot(dist), raw, rev, privateKey));
  writeFileSync(pin, publicKey);
  cpSync(dist, backup, { recursive: true });
  const start = (revision = rev) => loadRelease(dist, signed, revision, signature, pin);
  const running = start();
  writeFileSync(join(dist, "index.html"), "damaged");
  assert.equal(running.get("/index.html").toString(), "<main>fixture</main>");
  assert.throws(() => start(), /digest/);
  rmSync(dist, { recursive: true });
  cpSync(backup, dist, { recursive: true });
  assert.throws(() => start("f".repeat(40)), /revision/);
  assert.deepEqual(start(), running);
});

const loopback = process.env.SEALED_TEST_TRANSPORT === "loopback";
test(`serve via ${loopback ? "loopback" : "Unix socket"} only after successful verification`, async (t) => {
  const { root, cwd, dist, rev } = fixture(t);
  const { privateKey, publicKey } = keys();
  const raw = manifest(dist, cwd);
  const cli = fileURLToPath(new URL("./serve.mjs", import.meta.url));
  const signed = join(root, "manifest.json");
  const sig = join(root, "manifest.sig");
  const pin = join(root, "release.pub");
  const socketPath = join(root, "managed.sock");
  const env = { ...process.env, SEALED_SOCKET: loopback ? "" : socketPath };
  const endpoint = loopback ? { host: "127.0.0.1", port: 7080 } : { socketPath };
  writeFileSync(signed, raw);
  writeFileSync(pin, publicKey);
  writeFileSync(sig, signBuild(snapshot(dist), raw, rev, privateKey));
  const args = [cli, dist, signed, rev, sig, pin];
  const child = spawn(process.execPath, args, { env });
  child.stderr.pipe(process.stderr);
  const done = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const get = () => new Promise((resolve, reject) => {
    const req = request({ ...endpoint, path: "/enterprise", headers: { Host: "127.0.0.1:7080" } }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.end();
  });
  let body;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    try { body = await get(); break; }
    catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      await delay(25);
    }
  }
  assert.equal(body, "<main>fixture</main>");
  child.kill("SIGTERM");
  assert.equal((await done)[0], 0);
  assert.equal(existsSync(socketPath), false);
  writeFileSync(sig, "invalid");
  assert.throws(() => execFileSync(process.execPath, args, { env, timeout: 3000, stdio: "pipe" }), /signature/);
  assert.equal(existsSync(socketPath), false);
});
