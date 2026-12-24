#!/usr/bin/env node
/**
 * EAS Build pre-install hook: cross-compile the native Facet grid decoder
 * (crates/sealed-facet) into the iOS xcframework before `pod install`.
 *
 * Why pre-install, not post-install: on iOS, `eas-build-post-install` runs
 * after `npm install`, `expo prebuild`, AND `pod install` — too late, because
 * the SealedFacet podspec decides stub-vs-real at `pod install` time by
 * checking for ios/SealedFacet.xcframework/Info.plist. Pre-install runs
 * before all of that, so the framework is in place when the podspec is
 * evaluated. (Expo docs: "How EAS CLI uploads your project" — the default
 * workflow uploads from the git repo root, so crates/ and tools/ are present
 * on the builder; this hook fails loudly if they are not.)
 *
 * Runs on the EAS macOS builder with plain Node (no dependencies installed
 * yet), so this file uses only node: builtins.
 * - Non-macOS builders (Android/Linux): no-op, exit 0.
 * - macOS: makes sure a Rust toolchain exists (installs rustup when cargo
 *   or rustup is missing — a bare `cargo` without rustup is not enough,
 *   because tools/build-facet-native.sh calls `rustup target add`), installs
 *   the three iOS targets explicitly, then runs the build script. Any failure
 *   exits non-zero so a broken Rust build fails the EAS build instead of
 *   silently shipping the stub decoder (which would report
 *   nativeFacetAvailable() === false).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "[eas-build-facet-ios]";
const log = (msg) => console.log(`${TAG} ${msg}`);
const fail = (msg) => {
  console.error(`${TAG} ERROR: ${msg}`);
  process.exit(1);
};

log(`starting (node ${process.version}, platform ${process.platform})`);

if (process.platform === "linux") {
  log("Android builder — compiling libsealed_facet.so");
  const repoRootLinux = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const buildScriptLinux = resolve(repoRootLinux, "tools", "build-facet-native.sh");
  if (!existsSync(buildScriptLinux)) fail(`build script not found at ${buildScriptLinux}`);
  const homeLinux = process.env.HOME ?? homedir();
  const cargoBinLinux = resolve(homeLinux, ".cargo", "bin");
  const envLinux = { ...process.env, PATH: `${cargoBinLinux}:${process.env.PATH ?? ""}` };
  const runLinux = (cmd, args) => {
    log(`$ ${cmd} ${args.join(" ")}`);
    const result = spawnSync(cmd, args, { stdio: "inherit", env: envLinux });
    if (result.error) fail(`failed to spawn ${cmd}: ${result.error.message}`);
    if (result.status !== 0) fail(`${cmd} exited with code ${result.status}`);
  };
  const checkLinux = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore", env: envLinux }).status === 0;
  if (!checkLinux("cargo", ["--version"]) || !checkLinux("rustup", ["--version"])) {
    runLinux("sh", ["-c", "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable"]);
  }
  if (!checkLinux("cargo-ndk", ["--version"])) runLinux("cargo", ["install", "cargo-ndk", "--locked"]);
  runLinux("bash", [buildScriptLinux, "android"]);
  const so = resolve(repoRootLinux, "apps/mobile/modules/sealed-facet/android/src/main/jniLibs/arm64-v8a/libsealed_facet.so");
  if (!existsSync(so)) fail(`Android Facet library missing at ${so}`);
  log("built Android Facet decoder");
  process.exit(0);
}

if (process.platform !== "darwin") {
  log(`skipping — platform is ${process.platform}, not macOS or Linux`);
  process.exit(0);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const workspaceFile = resolve(repoRoot, "pnpm-workspace.yaml");
if (!existsSync(workspaceFile)) {
  fail(`repo root not found: no pnpm-workspace.yaml at ${repoRoot}`);
}
const buildScript = resolve(repoRoot, "tools", "build-facet-native.sh");
const crateManifest = resolve(repoRoot, "crates", "sealed-facet", "Cargo.toml");
const xcframeworkPlist = resolve(
  repoRoot,
  "apps",
  "mobile",
  "modules",
  "sealed-facet",
  "ios",
  "SealedFacet.xcframework",
  "Info.plist",
);
if (!existsSync(buildScript)) {
  fail(`build script not found at ${buildScript} — is the monorepo root uploaded to the builder?`);
}
if (!existsSync(crateManifest)) {
  fail(`crate manifest not found at ${crateManifest} — is the monorepo root uploaded to the builder?`);
}

const home = process.env.HOME ?? homedir();
const cargoBin = resolve(home, ".cargo", "bin");
const env = { ...process.env, PATH: `${cargoBin}:${process.env.PATH ?? ""}` };

const run = (cmd, args, opts = {}) => {
  log(`$ ${cmd} ${args.join(" ")}`);
  const result = spawnSync(cmd, args, { stdio: "inherit", env, ...opts });
  if (result.error) fail(`failed to spawn ${cmd}: ${result.error.message}`);
  if (result.status !== 0) fail(`${cmd} exited with code ${result.status}`);
  return result;
};

const check = (cmd, args) =>
  spawnSync(cmd, args, { stdio: "ignore", env }).status === 0;

// Rust toolchain: the build script needs `rustup` (it calls
// `rustup target add`) and a default toolchain, not just any `cargo`.
// EAS macOS builders do not guarantee either, and a bare cargo without
// rustup fails the build script instantly — so check both and install
// rustup (stable, minimal profile) when either is missing.
if (!check("cargo", ["--version"]) || !check("rustup", ["--version"])) {
  log("cargo or rustup not found — installing rustup (stable, minimal profile)");
  run("sh", [
    "-c",
    "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable",
  ]);
}
run("cargo", ["--version"]);
run("rustup", ["--version"]);
run("rustup", ["toolchain", "list"]);
run("rustup", [
  "target",
  "add",
  "aarch64-apple-ios",
  "aarch64-apple-ios-sim",
  "x86_64-apple-ios",
]);

log(`building xcframework via ${buildScript}`);
run("bash", [buildScript, "ios"], { cwd: repoRoot });

if (!existsSync(xcframeworkPlist)) {
  fail(`build script finished but ${xcframeworkPlist} is missing — the podspec will build a stub`);
}
log("built SealedFacet.xcframework — pod install will pick up the real decoder");
