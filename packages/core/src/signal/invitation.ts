/**
 * Durable invitations. A link or QR grants the right to request pairing or pickup;
 * it never grants vault access. Secrets live in the URL fragment.
 */
import { concat, utf8 } from "../bytes";
import { randomBytes, sha256 } from "../crypto/primitives";
import { decode, encode, sign, validatePublic, verify, type Device, type PublicDevice } from "../enterprise/crypto";
import type { InvitationRecord, InvitationState } from "./contracts";
import { INVITATION_NOTE_MAX, INVITATION_TTL_MS, SIGNAL_CONTRACT_VERSION } from "./limits";
import { isAddress, normalizeAddress } from "./directory";

const INVITE = "sealed/signal/invite/1";

export interface CreatedInvitation {
  record: InvitationRecord;
  secret: string;
}

function hashSecret(secret: Uint8Array): string {
  return encode(sha256(secret));
}

function cleanNote(note: string): string {
  const value = note.trim();
  if (value.length > INVITATION_NOTE_MAX) throw new Error("invitation note is too long");
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("invitation note contains control characters");
  return value;
}

export function createInvitation(
  from: Device,
  opts: { toAddress?: string | null; note?: string; ttlMs?: number; now?: number } = {},
): CreatedInvitation {
  const now = opts.now ?? Date.now();
  const secret = randomBytes(16);
  const id = encode(randomBytes(16));
  const toAddress = opts.toAddress ? normalizeAddress(opts.toAddress) : null;
  const body = {
    version: SIGNAL_CONTRACT_VERSION,
    id,
    from: from.public.id,
    toAddress,
    linkSecretHash: hashSecret(secret),
    note: cleanNote(opts.note ?? ""),
    createdAt: now,
    expiresAt: now + (opts.ttlMs ?? INVITATION_TTL_MS),
    state: "pending" as const,
    fromDevice: from.public,
  };
  return {
    secret: encode(secret),
    record: { ...body, signature: sign(from, INVITE, body) },
  };
}

export function verifyInvitation(record: InvitationRecord, from: PublicDevice, now = Date.now()): void {
  validatePublic(from);
  if (record.version !== SIGNAL_CONTRACT_VERSION || record.from !== from.id) throw new Error("invitation sender mismatch");
  if (record.expiresAt <= now && record.state === "pending") throw new Error("expired");
  const { signature, ...body } = record;
  if (!verify(from, INVITE, body, signature)) throw new Error("invitation signature");
}

export function invitationLink(origin: string, id: string, secret: string): string {
  return `${origin.replace(/\/+$/, "")}/i/${id}#${secret}`;
}

export function parseInvitationLink(text: string): { origin: string; id: string; secret: string } {
  const url = new URL(text.trim());
  const m = url.pathname.match(/^\/i\/([A-Za-z0-9_-]+)\/?$/);
  if (!m) throw new Error("not an invitation");
  const secret = url.hash.replace(/^#/, "");
  if (!secret) throw new Error("invitation is missing its secret");
  return { origin: url.origin, id: m[1]!, secret };
}

export function invitationSecretMatches(record: InvitationRecord, secret: string): boolean {
  try {
    return hashSecret(decode(secret)) === record.linkSecretHash;
  } catch {
    return false;
  }
}

const TRANSITIONS: Record<InvitationState, InvitationState[]> = {
  pending: ["accepted", "declined", "cancelled", "expired", "replaced"],
  accepted: [],
  declined: [],
  cancelled: [],
  expired: [],
  replaced: [],
};

export function transitionInvitation(record: InvitationRecord, next: InvitationState, now = Date.now()): InvitationRecord {
  if (!TRANSITIONS[record.state].includes(next)) throw new Error(`invitation cannot move from ${record.state} to ${next}`);
  if (next !== "expired" && record.expiresAt <= now) throw new Error("expired");
  return { ...record, state: next };
}

export function invitationAad(id: string): Uint8Array {
  return concat(utf8("sealed/signal/invite/"), utf8(id));
}

export { isAddress };
