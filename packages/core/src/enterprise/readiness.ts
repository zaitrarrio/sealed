import { sha384 } from "@noble/hashes/sha2.js";
import { encode, hash, sign, validatePublic, verify, type Device, type PublicDevice } from "./crypto";

/** A pair denotes one matched fixture, participant cohort and equipment set.
 * Use a fresh opaque ID for every pair. No document or participant names. */
export type Trial = {
  pair: string;
  method: "baseline" | "sealed";
  success: boolean;
  elapsedMs: number;
  retries: number;
  interventions: number;
  copies: number;
  staffMinutes: number;
  supportMinutes: number;
};
export type Metrics = {
  attempts: number;
  completed: number;
  medianMs: number | null;
  slowestMs: number | null;
  retries: number;
  interventions: number;
  copies: number;
  staffMinutes: number;
  supportMinutes: number;
  totalCost: number;
  costPerSuccess: number | null;
};

const amount = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1e9;
const count = (v: number) => Number.isInteger(v) && amount(v);

function metrics(rows: Trial[], staffHourly: number, supportHourly: number): Metrics {
  const times = rows.map(r => r.elapsedMs).sort((a, b) => a - b);
  const n = times.length;
  const sum = (key: "retries" | "interventions" | "copies" | "staffMinutes" | "supportMinutes") =>
    rows.reduce((a, row) => a + row[key], 0);
  const completed = rows.filter(r => r.success).length;
  const staffMinutes = sum("staffMinutes"), supportMinutes = sum("supportMinutes");
  const totalCost = (staffMinutes * staffHourly + supportMinutes * supportHourly) / 60;
  return {
    attempts: n, completed, medianMs: n ? (times[(n - 1) >> 1]! + times[n >> 1]!) / 2 : null,
    slowestMs: times.at(-1) ?? null, retries: sum("retries"), interventions: sum("interventions"),
    copies: sum("copies"), staffMinutes, supportMinutes, totalCost,
    costPerSuccess: completed ? totalCost / completed : null,
  };
}

/** Never silently discard a failed or unmatched attempt. */
export function compareTrials(trials: readonly Trial[], staffHourly: number, supportHourly: number) {
  if (!amount(staffHourly) || !amount(supportHourly)) throw new Error("Invalid hourly cost");
  const pairs = new Map<string, number>();
  const baseline: Trial[] = [], sealed: Trial[] = [];
  for (const t of trials) {
    if (typeof t.pair !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(t.pair)
      || (t.method !== "baseline" && t.method !== "sealed") || typeof t.success !== "boolean"
      || !amount(t.elapsedMs) || !amount(t.staffMinutes) || !amount(t.supportMinutes)
      || !count(t.retries) || !count(t.interventions) || !count(t.copies)) {
      throw new Error("Invalid trial measurements");
    }
    const mask = t.method === "baseline" ? 1 : 2;
    const seen = pairs.get(t.pair) ?? 0;
    if (seen & mask) throw new Error("Use one trial per method in each pair");
    pairs.set(t.pair, seen | mask);
    (t.method === "baseline" ? baseline : sealed).push(t);
  }
  const matched = [...pairs.values()].filter(v => v === 3).length;
  return {
    pairs: matched, paired: matched > 0 && matched === pairs.size, unmatched: pairs.size - matched,
    baseline: metrics(baseline, staffHourly, supportHourly), sealed: metrics(sealed, staffHourly, supportHourly),
    rates: { staffHourly, supportHourly },
    exclusions: ["Implementation", "Hardware", "Training", "Service charges"],
    basis: "All attempts. Labor only. Staff minutes exclude separately recorded support time.",
  };
}

// No default or self-selected signing authorities. Approvals refer to a
// specific scoped record set. The referenced reports must be reviewed by their
// responsible parties outside the app before signing. No certification inferred.
export const gates = [
  { id: "release", role: "builder", label: "Reproduced build, inventory and signed artifacts" },
  { id: "device", role: "field", label: "Device protection, denials and offline field trials" },
  { id: "recovery", role: "records", label: "Custodian recovery, retention and hold drill" },
  { id: "boundary", role: "operator", label: "Isolation, monitoring, rollback and restore" },
  { id: "assurance", role: "assessor", label: "Independent review, applicable profiles and module evidence" },
  { id: "value", role: "buyer", label: "Paired trial report and expansion decision" },
  { id: "prime", role: "prime", label: "Prime authority, scope, credentials, signed rights and phase prices" },
  { id: "partner1", role: "partner1", label: "Partner 1 workshare, credentials, references and permission" },
  { id: "partner2", role: "partner2", label: "Partner 2 workshare, credentials, references and permission" },
  { id: "authorization", role: "sponsor", label: "Dated sponsor approval for this operating boundary" },
] as const;
export type Gate = (typeof gates)[number];
export type Authorities = Partial<Record<Gate["role"], PublicDevice>>;
export type Scope = {
  build: string;
  policy: string;
  boundary: string;
  sites: string;
  dataClass: string;
  configuration: string;
  support: string;
  exceptions: string;
  monitoring: string;
  ordering: string;
  reviewBy: number;
};
export type Approval = {
  record: {
    version: 1;
    gate: Gate["id"];
    authority: string;
    scope: string;
    evidenceDigest: string;
    issued: number;
    until: number;
  };
  signature: string;
};

const context = "sealed/enterprise/gate/v1";
const validTime = (n: number) => Number.isSafeInteger(n) && n > 0;
const validDigest = (d: string) => typeof d === "string" && /^[A-Za-z0-9_-]{64}$/.test(d);
function scopeDigest(scope: Scope, now: number): string {
  const fields = ["build", "policy", "boundary", "sites", "dataClass", "configuration",
    "support", "exceptions", "monitoring", "ordering"] as const;
  if (!validTime(now) || !validTime(scope.reviewBy) || scope.reviewBy <= now ||
    Object.keys(scope).length !== fields.length + 1 || fields.some(key =>
      typeof scope[key] !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(scope[key]))) {
    throw new Error("Incomplete or expired deployment scope");
  }
  return hash([context, scope]);
}

export function signGate(
  device: Device, gate: Gate["id"], scope: Scope, evidenceDigest: string, until: number, now = Date.now(),
): Approval {
  if (!gates.some(g => g.id === gate) || !validDigest(evidenceDigest)
    || !validTime(until) || until <= now || until > scope.reviewBy) {
    throw new Error("Invalid gate, evidence digest or review interval");
  }
  const record: Approval["record"] = {
    version: 1, gate, authority: device.public.id, scope: scopeDigest(scope, now), evidenceDigest, issued: now, until,
  };
  return { record, signature: sign(device, context, record) };
}

/** Pass the expected scope and authority keys from an independent trust store.
 * Removing a key blocks the gate. Never accept authority keys from the packet. */
export function evaluateReadiness(
  scope: Scope, authorities: Authorities, approvals: readonly Approval[], now = Date.now(),
): { ready: boolean; missing: Gate["id"][] } {
  const blocked = () => ({ ready: false, missing: gates.map(g => g.id) });
  try {
    const expected = scopeDigest(scope, now);
    if (!Array.isArray(approvals) || approvals.length > gates.length
      || approvals.some(a => !gates.some(g => g.id === a.record.gate))) return blocked();
    const used = new Set<string>();
    const missing: Gate["id"][] = [];
    for (const { id, role } of gates) {
      const key = authorities[role];
      const matches = approvals.filter(a => a.record.gate === id);
      const approval = matches[0];
      if (!key || matches.length !== 1 || !approval || used.has(key.signing)) {
        missing.push(id);
        continue;
      }
      validatePublic(key);
      used.add(key.signing);
      const r = approval.record;
      if (r.version !== 1 || r.authority !== key.id || r.scope !== expected || !validDigest(r.evidenceDigest)
        || !validTime(r.issued) || r.issued > now || !validTime(r.until) || r.until <= now || r.until > scope.reviewBy
        || !verify(key, context, r, approval.signature)) missing.push(id);
    }
    return { ready: !missing.length, missing };
  } catch {
    return blocked();
  }
}

/** The release reviewer must have the actual material each authority saw.
 * These are fixed filenames inside the corresponding gate directory.
 * A document's meaning, applicability and quality require human review. */
export const requiredEvidence = {
  release: ["signed-manifest", "inventory", "second-build", "test-report"],
  device: ["enrollment", "denials", "storage-residue", "physical-trials", "offline-network-observations"],
  recovery: ["custody", "replacement", "renewal", "holds", "emergency-drill", "disposal-scope"],
  boundary: ["network-map", "monitoring", "restore", "rollback", "egress-test"],
  assurance: ["profile-matrix", "module-scope", "test-vectors", "signing-migration", "independent-review", "remediation"],
  value: ["matched-trials", "buyer-expansion-decision"],
  prime: ["signatory", "software-rights", "credentials", "phase-prices", "order-eligibility", "approved-language"],
  partner1: ["signed-workshare", "credentials", "references", "contacts", "approved-language"],
  partner2: ["signed-workshare", "credentials", "references", "contacts", "approved-language"],
  authorization: ["sponsor-decision", "acquisition", "cloud-scope", "system-authorization", "classification",
    "incident-owner", "change-control", "monitoring"],
} as const satisfies Record<Gate["id"], readonly string[]>;

for (const gate of gates) {
  Object.freeze(gate);
  Object.freeze(requiredEvidence[gate.id]);
}
Object.freeze(gates);
Object.freeze(requiredEvidence);

export type EvidenceReader = (id: Gate["id"], name: string) => Uint8Array;

/** Commit to the gate, filenames and exact bytes in the offline review folder. */
export function evidenceDigest(id: Gate["id"], read: EvidenceReader): string {
  if (!gates.some(g => g.id === id)) throw new Error("Unknown review gate");
  const digests = requiredEvidence[id].map(name => {
    const bytes = read(id, name);
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("Missing evidence");
    return [name, encode(sha384(bytes))];
  });
  return hash([context, "evidence", id, digests]);
}

export function evaluateRelease(
  scope: Scope, authorities: Authorities, approvals: readonly Approval[], read: EvidenceReader, now = Date.now(),
): { ready: boolean; missing: Gate["id"][] } {
  const { missing } = evaluateReadiness(scope, authorities, approvals, now);
  for (const { id } of gates) {
    if (missing.includes(id)) continue;
    try {
      const approval = approvals.find(a => a.record.gate === id);
      if (approval?.record.evidenceDigest !== evidenceDigest(id, read)) missing.push(id);
    } catch {
      missing.push(id);
    }
  }
  return { ready: !missing.length, missing };
}
