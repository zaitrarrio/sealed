import { appendAudit, type AuditAction, type AuditEntry, type AuditReason } from "@sealed/core/enterprise/audit";
import {
  encode, newDevice, random, sign, verify, validateDevice, validatePublic, type Device, type PublicDevice,
} from "@sealed/core/enterprise/crypto";
import type { Trial } from "@sealed/core/enterprise/readiness";
import { MANAGED } from "../lib/managed";

export const build = import.meta.env.VITE_SEALED_BUILD || "dev";
const hardware = import.meta.env.VITE_SEALED_REQUIRE_HARDWARE;
export const unsupported = hardware !== undefined && hardware !== "0";
// An explicit opt-in is required for plaintext on a managed installation.
export const canExport = import.meta.env.VITE_SEALED_ALLOW_EXPORT === "1"
  || (!MANAGED && import.meta.env.VITE_SEALED_ALLOW_EXPORT === undefined);
export const policy = "pilot-v2-" + (MANAGED ? "isolated" : "preview") + (canExport ? "-export" : "-verify");
export const identifier = () => encode(random(24));
const maxSize = 48 * 1024 * 1024;
const utf8 = new TextEncoder();
const cardScope = "sealed/enrollment/software/2";
export type Card = { device: PublicDevice; issued: number; signature: string };
export type Contact = { card: Card; name: string; until: number; revoked: boolean };
export type Profile = {
  device: Device; contacts: Contact[]; used: string[]; vaults: unknown; trials: Trial[]; log: AuditEntry[];
};
export type Session = { profile: Profile; key: CryptoKey; salt: Uint8Array<ArrayBuffer>; version: number };
export type Commit = (patch: Partial<Pick<Profile, "contacts" | "used" | "vaults" | "trials">>,
  action: AuditAction, id: string, reason?: AuditReason) => Promise<void>;
type RecordData = { version: number; salt: Uint8Array<ArrayBuffer>; nonce: Uint8Array<ArrayBuffer>; data: ArrayBuffer };

export function card(device: Device, issued = Date.now()): Card {
  return { device: device.public, issued, signature: sign(device, cardScope, [device.public, issued]) };
}

export function checkCard(value: Card, now = Date.now()) {
  validatePublic(value.device);
  if (Object.keys(value).sort().join() !== "device,issued,signature" || !Number.isSafeInteger(value.issued)
    || now < value.issued || now - value.issued >= 15 * 60_000
    || !verify(value.device, cardScope, [value.device, value.issued], value.signature)) {
    throw new Error("Request a new device card and check both clocks.");
  }
}

export function enroll(profile: Profile, proof: Card, name: string, now = Date.now()): Contact[] {
  checkCard(proof, now);
  const id = proof.device.id;
  const prior = profile.contacts.find(c => c.card.device.id === id);
  name = name.trim();
  if (!name || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name) || profile.contacts.some(c =>
    !c.revoked && c.card.device.id !== id && c.name.toLowerCase() === name.toLowerCase())) {
    throw new Error("Use a unique device name up to 40 characters.");
  }
  if (id === profile.device.public.id || prior?.revoked || (prior && prior.card.issued >= proof.issued)) {
    throw new Error("Use a new card from a different, eligible device. Revocation requires new keys.");
  }
  const until = proof.issued + 30 * 86_400_000;
  return [{ card: proof, name, until, revoked: false }, ...profile.contacts.filter(c => c !== prior)];
}

export function active(profile: Profile, now = Date.now()) {
  if (unsupported || now < (profile.log.at(-1)?.event.time ?? 0)) return [];
  return [profile.device.public, ...profile.contacts.filter(c => !c.revoked && c.until > now
    && c.card.issued <= now).map(c => c.card.device)];
}

// Serialize profile and audit writes through a single read/write transaction.
// No async crypto inside the transaction. Compare revisions to reject stale tabs.
async function access(next?: RecordData): Promise<RecordData | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(MANAGED ? "sealed-enterprise-v2" : "sealed-pilot-v2", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("profile");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<RecordData | undefined>((resolve, reject) => {
      const tx = db.transaction("profile", next ? "readwrite" : "readonly", { durability: "strict" });
      const store = tx.objectStore("profile");
      const read = store.get("local");
      read.onsuccess = () => {
        if (!next) return;
        if ((read.result?.version ?? 0) !== next.version - 1) { tx.abort(); return; }
        store.put(next, "local");
      };
      tx.oncomplete = () => resolve(read.result);
      tx.onabort = () => reject(new Error("Storage changed or unavailable. Lock and reopen this workspace."));
    });
  } finally { db.close(); }
}

export async function exists() { return !!(await access()); }

async function derive(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  if (passphrase.trim().length < 12) throw new Error("Use at least 12 characters.");
  const bytes = utf8.encode(passphrase);
  try {
    const key = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt },
      key, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally { bytes.fill(0); }
}

const aad = (version: number) => utf8.encode("sealed/profile/2/" + version);

export async function unlock(passphrase: string, create: boolean): Promise<Session> {
  if (unsupported) throw new Error("A verified hardware key is required.");
  const record = await access();
  if (!!record === create) throw new Error("Storage changed. Reload the page.");
  const salt = record?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const key = await derive(passphrase, salt);
  if (!record) {
    const profile = { device: newDevice(), contacts: [], used: [], vaults: null, trials: [], log: [] };
    return write({ profile, key, salt, version: 0 }, profile, "enroll", profile.device.public.id);
  }
  const { version, nonce, data } = record;
  if (!Number.isSafeInteger(version) || version < 1 || data.byteLength > maxSize + 16) throw new Error("Invalid storage.");
  const clear = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce,
    additionalData: aad(version) }, key, data));
  try {
    const profile = JSON.parse(new TextDecoder().decode(clear)) as Profile;
    validateDevice(profile.device);
    if (profile.log.length !== version) throw new Error("Invalid log.");
    const session = { profile, key, salt, version };
    // Preserve read-only receipt review when the log is full.
    if (version >= 2048) return session;
    return write(session, profile, "unlock", profile.device.public.id);
  } finally { clear.fill(0); }
}

export async function write(session: Session, profile: Profile, action: AuditAction,
  request: string, reason: AuditReason = "ok"): Promise<Session> {
  if (unsupported) throw new Error("Software key blocked.");
  const version = session.version + 1;
  const log = appendAudit(session.profile.device, session.profile.log, { build, policy, action, request, reason });
  const next = { ...profile, log };
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const clear = utf8.encode(JSON.stringify(next));
  try {
    if (clear.byteLength > maxSize) throw new Error("Workspace full. Archive the signed records.");
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(version) },
      session.key, clear);
    await access({ version, nonce, salt: session.salt, data });
    return { ...session, version, profile: next };
  } finally { clear.fill(0); }
}

export function save(filename: string, blob: Blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  try { link.click(); } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }
}

export function saveJSON(filename: string, value: unknown) {
  save(filename, new Blob([JSON.stringify(value)], { type: "application/json" }));
}
