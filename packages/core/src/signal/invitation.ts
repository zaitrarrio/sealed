/**
 * Durable invitations. A link or QR grants the right to request pairing or pickup;
 * it never grants vault access. Secrets live in the URL fragment.
 */
import { parseCode } from "../protocol/codes";
import { concat, ctEqual, utf8 } from "../bytes";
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
  if (record.state !== "pending" || decode(record.id).length !== 16 || decode(record.linkSecretHash).length !== 32 ||
      !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) ||
      record.expiresAt <= record.createdAt || record.expiresAt - record.createdAt > INVITATION_TTL_MS ||
      record.createdAt > now + 60_000 || cleanNote(record.note) !== record.note ||
      (record.toAddress !== null && normalizeAddress(record.toAddress) !== record.toAddress)) throw new Error("invalid invitation");
  if (record.expiresAt <= now) throw new Error("expired");
  const { signature, ...body } = record;
  if (!verify(from, INVITE, body, signature)) throw new Error("invitation signature");
}

export function invitationLink(origin: string, id: string, secret: string): string {
  return `${origin.replace(/\/+$/, "")}/i/${id}#${secret}`;
}

export function parseInvitationLink(text: string, origins?: readonly string[]): { origin: string; id: string; secret: string } {
  const parsed = parseCode(text, origins);
  if (parsed.kind !== "invite") throw new Error("not an invitation");
  return { origin: parsed.origin, id: parsed.invitationId, secret: encode(parsed.secret) };
}

export function invitationSecretMatches(record: InvitationRecord, secret: string): boolean {
  try {
    return decode(secret).length === 16 && ctEqual(sha256(decode(secret)), decode(record.linkSecretHash));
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
