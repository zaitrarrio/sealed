/** Offline, read-only workstation helper. No private keys or network required. */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyReceipt } from "../src/enterprise/audit";
import {
  evaluateRelease, evidenceDigest, gates, requiredEvidence, type EvidenceReader,
} from "../src/enterprise/readiness";

function bytes(path: string, limit = 16 * 1024 * 1024) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > limit) throw new Error("Unsupported input");
  return readFileSync(path);
}
const json = (path: string, limit?: number) => JSON.parse(bytes(path, limit).toString("utf8"));
const reports = (folder: string): EvidenceReader => (gate, name) => {
  const dir = join(folder, gate);
  if (!lstatSync(dir).isDirectory()) throw new Error("Unsupported gate directory");
  return bytes(join(dir, name));
};

function review(command: string | undefined, args: string[]): boolean {
  if (command === "receipt" && args.length === 3) {
    const key = json(args[0]!, 16384);
    const pin = bytes(args[1]!, 128).toString("utf8").trim();
    const ok = verifyReceipt(key, json(args[2]!, 24 * 1024 * 1024), pin);
    console.log(ok ? "Verified receipt through the trusted checkpoint." : "Receipt verification failed.");
    return ok;
  }
  if (command === "requirements" && !args.length) {
    console.log(JSON.stringify(requiredEvidence, null, 2));
    return true;
  }
  if (command === "digest" && args.length === 2) {
    const gate = gates.find(g => g.id === args[0]);
    if (!gate) throw new Error("Unknown gate");
    console.log(evidenceDigest(gate.id, reports(args[1]!)));
    return true;
  }
  if (command === "gates" && args.length === 4) {
    const result = evaluateRelease(json(args[0]!, 8192), json(args[1]!, 131072), json(args[2]!, 131072), reports(args[3]!));
    console.log(JSON.stringify(result));
    return result.ready;
  }
  console.error("Expected receipt KEY PIN RECEIPT | requirements | digest GATE FOLDER | gates SCOPE KEYS APPROVALS FOLDER");
  return false;
}

try {
  if (!review(process.argv[2], process.argv.slice(3))) process.exitCode = 1;
} catch {
  console.error("Cannot verify input. Check the review files and sizes.");
  process.exitCode = 1;
}
