#!/usr/bin/env node
/**
 * Provision and deploy one relay environment (production, dev, or preview).
 *
 * Provision creates every remote resource that environment's wrangler config names:
 * its D1 database (and writes the id back into wrangler.jsonc), its R2 bucket, the
 * transfer-object lifecycle rule (spec §9.4), and applied D1 migrations. IP_HASH_SECRET
 * is generated into a gitignored file. A Worker secret cannot exist before the Worker,
 * so deploy uploads that file with the first version (`wrangler deploy --secrets-file`).
 *
 * Deploy refuses to upload until the database, bucket, lifecycle rule, and migrations exist.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const relayDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(relayDir, "wrangler.jsonc");
const secretsDir = path.join(relayDir, ".secrets");

const ENVIRONMENTS = ["production", "dev", "preview"];
const REQUIRED_SECRETS = ["IP_HASH_SECRET"];
/** Backstop for objects the Durable Object alarms and hourly sweeper did not delete. */
const TRANSFER_LIFECYCLE = { name: "expire-31d", prefix: "t/", expireDays: 31, abortMultipartDays: 1 };
const SHARD_LIFECYCLE = { name: "expire-shard-31d", prefix: "s/", expireDays: 31, abortMultipartDays: 1 };

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseJsonc(text) {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(stripped);
}

function readConfig() {
  return parseJsonc(fs.readFileSync(configPath, "utf8"));
}

export function isPlaceholderDatabaseId(id) {
  return typeof id !== "string" || /^00000000-0000-0000-0000-00000000000[0-9a-f]$/i.test(id);
}

export function environmentTarget(config, name) {
  if (!ENVIRONMENTS.includes(name)) {
    throw new Error(`Environment must be one of ${ENVIRONMENTS.join(", ")}`);
  }
  const block = name === "production" ? config : config.env?.[name];
  if (!block) throw new Error(`wrangler.jsonc has no ${name} environment`);
  const databases = block.d1_databases ?? [];
  const buckets = block.r2_buckets ?? [];
  if (databases.length === 0) throw new Error(`${name} declares no D1 database`);
  if (buckets.length === 0) throw new Error(`${name} declares no R2 bucket`);
  return {
    name,
    workerName: block.name,
    envArgs: name === "production" ? [] : ["--env", name],
    databases,
    buckets,
    publicUrl: block.vars?.PUBLIC_URL ?? "",
  };
}

function wrangler(args, { input } = {}) {
  return spawnSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: relayDir,
    encoding: "utf8",
    input,
    env: { ...process.env, CI: "true" },
  });
}

function show(result) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

function run(args, options) {
  const result = wrangler(args, options);
  show(result);
  if (result.status !== 0) fail(`wrangler ${args.join(" ")} failed`);
  return result;
}

function parseJsonOutput(result) {
  const text = result.stdout ?? "";
  const start = text.search(/[[{]/);
  if (start < 0 || result.status !== 0) {
    show(result);
    fail("Wrangler did not return JSON");
  }
  return JSON.parse(text.slice(start));
}

function databaseRows() {
  const payload = parseJsonOutput(wrangler(["d1", "list", "--json"]));
  return Array.isArray(payload) ? payload : [];
}

function databaseUuid(row) {
  return row.uuid ?? row.database_id;
}

function writeDatabaseId(databaseName, databaseId) {
  const text = fs.readFileSync(configPath, "utf8");
  const pattern = new RegExp(`("database_name"\\s*:\\s*"${databaseName}"\\s*,\\s*"database_id"\\s*:\\s*")[^"]+(")`);
  if (!pattern.test(text)) fail(`Could not find ${databaseName} in wrangler.jsonc`);
  const next = text.replace(pattern, `$1${databaseId}$2`);
  if (next !== text) fs.writeFileSync(configPath, next);
}

function ensureDatabase(database, creating) {
  if (!creating && isPlaceholderDatabaseId(database.database_id)) {
    fail(`D1 ${database.database_name} has not been provisioned. Run provision for this environment.`);
  }
  const remote = databaseRows().find((row) => row.name === database.database_name);
  if (remote) {
    const uuid = databaseUuid(remote);
    if (!uuid) fail(`D1 database ${database.database_name} has no id`);
    if (!isPlaceholderDatabaseId(database.database_id) && database.database_id !== uuid) {
      fail(`${database.database_name} is ${uuid} on Cloudflare, but wrangler.jsonc says ${database.database_id}`);
    }
    writeDatabaseId(database.database_name, uuid);
    console.log(`D1 ${database.database_name} ${uuid}`);
    return;
  }
  if (!creating) fail(`D1 database ${database.database_name} does not exist. Run provision for this environment.`);
  if (!isPlaceholderDatabaseId(database.database_id)) {
    fail(`D1 database ${database.database_name} is missing, and wrangler.jsonc already has id ${database.database_id}`);
  }
  run(["d1", "create", database.database_name]);
  const created = databaseRows().find((row) => row.name === database.database_name);
  const uuid = created && databaseUuid(created);
  if (!uuid) fail(`Created ${database.database_name} but could not read its id`);
  writeDatabaseId(database.database_name, uuid);
  console.log(`D1 ${database.database_name} ${uuid}`);
}

function bucketExists(bucketName) {
  const result = wrangler(["r2", "bucket", "info", bucketName]);
  return result.status === 0;
}

function ensureBucket(bucket, creating) {
  if (bucketExists(bucket.bucket_name)) {
    console.log(`R2 ${bucket.bucket_name}`);
    return;
  }
  if (!creating) fail(`R2 bucket ${bucket.bucket_name} does not exist. Run provision for this environment.`);
  run(["r2", "bucket", "create", bucket.bucket_name]);
}

function lifecyclePresent(bucketName, rule = TRANSFER_LIFECYCLE) {
  const result = wrangler(["r2", "bucket", "lifecycle", "list", bucketName]);
  if (result.status !== 0) {
    show(result);
    fail(`Could not list lifecycle rules for ${bucketName}`);
  }
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`.includes(rule.name);
}

function ensureLifecycle(bucket, creating) {
  for (const rule of [TRANSFER_LIFECYCLE, SHARD_LIFECYCLE]) {
    if (lifecyclePresent(bucket.bucket_name, rule)) {
      console.log(`R2 lifecycle ${bucket.bucket_name} ${rule.name}`);
      continue;
    }
    if (!creating) {
      fail(`R2 bucket ${bucket.bucket_name} is missing the ${rule.name} lifecycle rule. Run provision for this environment.`);
    }
    run([
      "r2",
      "bucket",
      "lifecycle",
      "add",
      bucket.bucket_name,
      rule.name,
      rule.prefix,
      "--expire-days",
      String(rule.expireDays),
      "--abort-multipart-days",
      String(rule.abortMultipartDays),
      "--force",
    ]);
  }
}

function migrationOutput(target) {
  return wrangler(["d1", "migrations", "list", target.databases[0].database_name, "--remote", ...target.envArgs]);
}

function ensureMigrations(target, creating) {
  const listed = migrationOutput(target);
  const text = `${listed.stdout ?? ""}\n${listed.stderr ?? ""}`;
  if (listed.status !== 0) {
    show(listed);
    fail(`Could not list migrations for ${target.databases[0].database_name}`);
  }
  if (text.includes("No migrations to apply!")) {
    console.log(`D1 migrations applied on ${target.databases[0].database_name}`);
    return;
  }
  if (!text.includes("Migrations to be applied:")) {
    show(listed);
    fail(`Could not tell whether migrations are applied on ${target.databases[0].database_name}`);
  }
  if (!creating) {
    show(listed);
    fail(`D1 migrations are pending on ${target.databases[0].database_name}. Run provision for this environment.`);
  }
  show(listed);
  run(["d1", "migrations", "apply", target.databases[0].database_name, "--remote", ...target.envArgs]);
}

function secretsPath(environment) {
  return path.join(secretsDir, `${environment}.env`);
}

export function parseDotenv(text) {
  const values = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return values;
}

function readLocalSecrets(environment) {
  const file = secretsPath(environment);
  if (!fs.existsSync(file)) return {};
  return parseDotenv(fs.readFileSync(file, "utf8"));
}

function ensureLocalSecrets(target) {
  const current = readLocalSecrets(target.name);
  const generated = [];
  for (const name of REQUIRED_SECRETS) {
    if (current[name]) continue;
    current[name] = crypto.randomBytes(32).toString("base64url");
    generated.push(name);
  }
  fs.mkdirSync(secretsDir, { recursive: true });
  const body = `${Object.entries(current)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`;
  fs.writeFileSync(secretsPath(target.name), body, { mode: 0o600 });
  const relative = path.relative(relayDir, secretsPath(target.name));
  if (generated.length > 0) console.log(`Generated ${generated.join(", ")} in ${relative}`);
  else console.log(`Secrets file ${relative}`);
}

function remoteSecretNames(target) {
  const result = wrangler(["secret", "list", "--format", "json", ...target.envArgs]);
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    if (text.includes("not found")) return null;
    show(result);
    fail(`Could not list secrets for ${target.workerName}`);
  }
  const payload = parseJsonOutput(result);
  return (Array.isArray(payload) ? payload : []).map((secret) => secret.name).filter(Boolean);
}

/** Secrets to upload with this deploy. Empty when the Worker already has them. */
function secretsForDeploy(target) {
  const remote = remoteSecretNames(target);
  const missing = remote === null ? REQUIRED_SECRETS : REQUIRED_SECRETS.filter((name) => !remote.includes(name));
  if (missing.length === 0) {
    console.log(`Secrets ${REQUIRED_SECRETS.join(", ")} on ${target.workerName}`);
    return [];
  }
  const local = readLocalSecrets(target.name);
  const absent = missing.filter((name) => !local[name]);
  if (absent.length > 0) {
    fail(`Missing ${absent.join(", ")} for ${target.name}. Run provision for this environment.`);
  }
  console.log(`Uploading ${missing.join(", ")} with ${target.workerName}`);
  return ["--secrets-file", secretsPath(target.name)];
}

function provision(target) {
  console.log(`Provisioning ${target.name} (${target.workerName})`);
  for (const database of target.databases) ensureDatabase(database, true);
  for (const bucket of target.buckets) {
    ensureBucket(bucket, true);
    ensureLifecycle(bucket, true);
  }
  ensureMigrations(environmentTarget(readConfig(), target.name), true);
  ensureLocalSecrets(target);
  console.log(`Provisioned ${target.name}`);
}

function deploy(target) {
  console.log(`Checking ${target.name} (${target.workerName})`);
  for (const database of target.databases) ensureDatabase(database, false);
  for (const bucket of target.buckets) {
    ensureBucket(bucket, false);
    ensureLifecycle(bucket, false);
  }
  ensureMigrations(target, false);
  const secretArgs = secretsForDeploy(target);
  console.log(`Deploying ${target.name}`);
  run(["deploy", ...secretArgs, ...target.envArgs]);
}

function main() {
  const [command, environment] = process.argv.slice(2);
  if (!command || !environment || !["provision", "deploy"].includes(command)) {
    fail(`Usage: node scripts/environment.mjs <provision|deploy> <${ENVIRONMENTS.join("|")}>`);
  }
  const target = environmentTarget(readConfig(), environment);
  if (command === "provision") provision(target);
  else deploy(target);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
