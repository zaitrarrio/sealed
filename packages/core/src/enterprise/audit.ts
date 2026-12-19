/**
 * One signed decision log per device. Reviewers pin the public device and keep
 * the latest checkpoint separately. This can detect loss from an anchored
 * prefix. It cannot establish that an offline actor logged every operation.
 */
import { hash, sign, validatePublic, verify, type Device, type PublicDevice } from "./crypto";

const actions = [
  "enroll", "revoke", "send", "receive", "create", "request", "approve", "deny", "withdraw", "open",
  "renew", "hold", "release", "recover", "rotate", "dispose", "verify", "review", "export", "lock", "unlock", "trial",
] as const;
const reasons = ["ok", "denied", "policy", "expired", "invalid", "unavailable", "failed", "cancelled"] as const;
export type AuditAction = (typeof actions)[number];
export type AuditReason = (typeof reasons)[number];
export type AuditInput = {
  action: AuditAction;
  reason: AuditReason;
  /** High-entropy opaque request ID. Never a filename, address or session link. */
  request: string;
  /** Public release identifiers, never case descriptions. */
  build: string;
  policy: string;
};
export type AuditEntry = {
  event: AuditInput & { time: number; actor: string; sequence: number; previous: string };
  signature: string;
};
export type Receipt = { version: 1; entries: AuditEntry[] };

const domain = "sealed/enterprise/audit/v1";
const first = hash([domain, "genesis"]);
const maxEvents = 2048;
const digest = /^[A-Za-z0-9_-]{64}$/;
const tag = /^[A-Za-z0-9_.:-]{1,96}$/;
const fields = ["action", "reason", "request", "build", "policy", "time", "actor", "sequence", "previous"];

function exact(value: unknown, keys: string[]): boolean {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function validInput(input: AuditInput): boolean {
  return actions.includes(input.action) && reasons.includes(input.reason)
    && typeof input.request === "string" && input.request.length >= 1 && input.request.length <= 512
    && typeof input.build === "string" && tag.test(input.build)
    && typeof input.policy === "string" && tag.test(input.policy);
}
function validEntry(entry: AuditEntry, sequence: number): boolean {
  if (!exact(entry, ["event", "signature"]) || !exact(entry.event, fields)) return false;
  const e = entry.event;
  return validInput(e) && e.sequence === sequence && Number.isSafeInteger(e.time) && e.time > 0
    && digest.test(e.request) && typeof e.actor === "string" && digest.test(e.actor)
    && typeof e.previous === "string" && digest.test(e.previous)
    && typeof entry.signature === "string" && /^[A-Za-z0-9_-]{6170}$/.test(entry.signature);
}
const actorRef = (id: string) => hash([domain, "device", id]);
const link = (entry: AuditEntry) => hash([domain, "link", entry]);

/** Commit the returned log atomically with the application state before release. */
export function appendAudit(
  device: Device, log: readonly AuditEntry[], input: AuditInput, now = Date.now(),
): AuditEntry[] {
  if (!validInput(input) || !Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid audit fields");
  if (log.length >= maxEvents) throw new Error("Audit log full. Archive and checkpoint before rotating.");
  const actor = actorRef(device.public.id);
  const last = log.at(-1);
  if (log.length && (!last || !validEntry(last, log.length) || last.event.time > now
    || last.event.actor !== actor || !verify(device.public, domain, last.event, last.signature))) {
    throw new Error("Untrusted audit head or clock rollback");
  }
  // Do not spread caller objects. Extra fields could contain sensitive data.
  const event: AuditEntry["event"] = {
    sequence: log.length + 1, previous: last ? link(last) : first, time: now, actor,
    request: hash([domain, "request", input.request]), action: input.action, reason: input.reason,
    build: input.build, policy: input.policy,
  };
  return [...log, { event, signature: sign(device, domain, event) }];
}

/** Archive this digest via a separately authenticated review channel. */
export function checkpoint(log: readonly AuditEntry[]): string {
  const last = log.at(-1);
  if (!last || !validEntry(last, log.length)) throw new Error("Missing audit head");
  return link(last);
}

export function exportReceipt(log: readonly AuditEntry[]): Receipt {
  if (!Array.isArray(log) || !log.length || log.length > maxEvents) throw new Error("Invalid audit count");
  const entries: AuditEntry[] = [];
  for (const entry of log) {
    if (!validEntry(entry, entries.length + 1)) throw new Error("Unexpected audit fields");
    entries.push({ event: { ...entry.event }, signature: entry.signature });
  }
  return { version: 1, entries };
}

/** Always pass a separately pinned key and expected checkpoint, never fields from the export. */
export function verifyReceipt(trusted: PublicDevice, receipt: unknown, trustedCheckpoint: string): boolean {
  try {
    if (!exact(receipt, ["version", "entries"])) return false;
    const { version, entries } = receipt as Receipt;
    if (version !== 1 || !Array.isArray(entries) || !entries.length || entries.length > maxEvents
      || typeof trustedCheckpoint !== "string" || !digest.test(trustedCheckpoint)
      || checkpoint(entries) !== trustedCheckpoint) return false;
    validatePublic(trusted);
    const actor = actorRef(trusted.id);
    let previous = first;
    let time = 0;
    for (const [i, entry] of entries.entries()) {
      if (!validEntry(entry, i + 1)) return false;
      const e = entry.event;
      if (e.actor !== actor || e.previous !== previous || e.time < time || !verify(trusted, domain, e, entry.signature)) {
        return false;
      }
      previous = link(entry);
      time = e.time;
    }
    return previous === trustedCheckpoint;
  } catch {
    return false;
  }
}
