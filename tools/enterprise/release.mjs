// Offline Ed25519 release envelope. Verification needs a separately trusted public key
// and approved revision. Nothing in this envelope grants deployment authority.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const fmt = "sealed-managed-v1";
const digest = (b) => createHash("sha384").update(b).digest("hex");
const cli = "node tools/enterprise/release.mjs";
const check = (ok, message) => { if (!ok) throw new Error(message); };
const message = (raw) => Buffer.concat([Buffer.from("sealed/release/ed25519/v1\0"), raw]);

// Snapshot once, verify these exact bytes and serve only the verified memory image.
export function snapshot(dir) {
  const files = new Map();
  const visit = (rel) => {
    const path = join(dir, rel);
    const st = lstatSync(path);
    check(!st.isSymbolicLink(), "symlinks forbidden");
    if (st.isDirectory()) {
      for (const child of readdirSync(path).sort()) visit(rel ? rel + "/" + child : child);
      return;
    }
    check(st.isFile() && !rel.endsWith(".map") && /^[A-Za-z0-9_./@-]+$/.test(rel), "unexpected build file");
    files.set("/" + rel, readFileSync(path));
  };
  visit("");
  return files;
}

function inventory(files, revision) {
  check(/^[a-f0-9]{40}$/.test(revision), "expected a full Git revision");
  check(files.has("/index.html"), "missing entry point");
  const js = [...files].filter(([k]) => k.startsWith("/assets/") && k.endsWith(".js"));
  check(js.some(([, b]) => b.includes(fmt)), "managed marker missing");
  check(js.some(([, b]) => b.includes(revision)), "client revision mismatch");
  return [...files].map(([path, data]) => ({ path, bytes: data.length, sha384: digest(data) }));
}

// Run at repository root on a clean checkout. Hash the lock and every emitted file.
// No timestamps or absolute paths, so a second builder can compare bytes directly.
export function manifest(dir, cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const revision = git("rev-parse", "HEAD");
  check(!git("status", "--porcelain", "--untracked-files=normal"), "dirty tree, build in a clean checkout and write evidence outside it");
  const read = (p) => readFileSync(join(cwd, p));
  const { dependencies } = JSON.parse(read("packages/core/package.json"));
  const providers = {};
  for (const name of ["@noble/ciphers", "@noble/curves", "@noble/hashes", "@noble/post-quantum", "shamir-secret-sharing"]) {
    check(/^\d+\.\d+\.\d+$/.test(dependencies[name]), "unlocked dependency " + name);
    providers[name] = dependencies[name];
  }
  const record = {
    format: fmt, revision, node: process.version, packageManager: JSON.parse(read("package.json")).packageManager,
    lockSha384: digest(read("pnpm-lock.yaml")), providers, releaseSignature: "Ed25519",
    assets: inventory(snapshot(dir), revision),
  };
  return Buffer.from(JSON.stringify(record, null, 2) + "\n");
}

function compare(files, raw, revision) {
  const record = JSON.parse(raw.toString("utf8"));
  check(record.format === fmt && record.revision === revision && record.releaseSignature === "Ed25519", "wrong profile or unapproved revision");
  check(isDeepStrictEqual(inventory(files, revision), record.assets), "artifact set or digest mismatch");
}

export function signBuild(files, raw, revision, privatePem) {
  compare(files, raw, revision);
  const key = createPrivateKey(privatePem);
  check(key.asymmetricKeyType === "ed25519", "expected an Ed25519 release key");
  return sign(null, message(raw), key);
}

export function verifyBuild(files, raw, revision, signature, publicPem) {
  check(publicPem.toString().trimStart().startsWith("-----BEGIN PUBLIC KEY-----"), "expected a pinned public key");
  const key = createPublicKey(publicPem);
  check(key.asymmetricKeyType === "ed25519" && verify(null, message(raw), key, signature), "untrusted signature");
  compare(files, raw, revision);
}

export function loadRelease(dir, manifestFile, revision, signatureFile, publicKeyFile) {
  const files = snapshot(dir);
  verifyBuild(files, readFileSync(manifestFile), revision, readFileSync(signatureFile), readFileSync(publicKeyFile));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "manifest" && args.length === 1) {
    process.stdout.write(manifest(args[0]));
  } else if (command === "sign" && args.length === 3) {
    const [dir, file, revision] = args;
    const pem = readFileSync(0);
    try {
      process.stdout.write(signBuild(snapshot(dir), readFileSync(file), revision, pem));
    } finally {
      pem.fill(0);
    }
  } else if (command === "verify" && args.length === 5) {
    const files = loadRelease(...args);
    console.log("Verified", files.size, "managed assets for", args[2]);
  } else {
    throw new Error(cli + " manifest DIST | sign DIST MANIFEST REV < PRIVATE_KEY | verify DIST MANIFEST REV SIG PINNED_PUBKEY");
  }
}
