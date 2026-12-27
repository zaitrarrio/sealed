/** Release preflight. Read local association files only. Never contacts the configured origin. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const directory = resolve(process.argv[2] ?? fileURLToPath(new URL("../../web/public/.well-known/", import.meta.url)));
const read = (name) => JSON.parse(readFileSync(resolve(directory, name), "utf8"));
const team = process.env.SEALED_APPLE_TEAM_ID || "P55B7RX799";
const bundle = process.env.SEALED_IOS_BUNDLE_ID || "to.sealed.app";
const pkg = process.env.SEALED_ANDROID_PACKAGE || "to.sealed.app";
const expected = process.env.SEALED_ANDROID_CERT_SHA256;
const apple = read("apple-app-site-association");
const android = read("assetlinks.json");
const ios = apple.applinks?.details?.find((d) => d.appIDs?.includes(team + "." + bundle));
const paths = new Set(ios?.components?.filter((c) => !c.exclude).map((c) => c["/"]));
for (const path of ["/i/*", "/c/*", "/p", "/d", "/k", "/h"]) {
  if (!paths.has(path)) throw new Error("Missing iOS link association for " + path);
}
if (!apple.webcredentials?.apps?.includes(team + "." + bundle)) throw new Error("Missing iOS webcredentials association");
const association = android.find((r) => r.relation?.includes("delegate_permission/common.handle_all_urls") &&
    r.target?.namespace === "android_app" && r.target.package_name === pkg);
if (!association) throw new Error("Missing Android verified link association for " + pkg);
if (!/^([A-F\d]{2}:){31}[A-F\d]{2}$/i.test(expected ?? "") ||
    !association.target.sha256_cert_fingerprints?.some((fp) => fp.toUpperCase() === expected.toUpperCase())) {
  throw new Error("Provide the release certificate SHA-256 as SEALED_ANDROID_CERT_SHA256 and install the matching assetlinks.json before release.");
}
console.log("The local association files match the configured app IDs, code paths and certificate.");
