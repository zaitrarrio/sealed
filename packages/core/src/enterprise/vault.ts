/**
 * Offline vault exchange. A packet carries ciphertext, public identities and
 * signed metadata only. Pin the owner when importing, persist the latest revision
 * and denials/withdrawals, and independently authenticate each requester.
 *
 * Time and revocation are enforced by participating clients. Exported packets
 * cannot be recalled. Independent endpoints must reconcile their journal before
 * approval. A quorum with the original keys or an authorized plaintext recipient
 * can retain copies. This module intentionally offers no destructive operation.
 */
import { changeLibraryBytes, type LibraryChange, type LibraryPatch } from "./vault-content";
import { combine, split } from "shamir-secret-sharing";
import { aesGcmSealSync, aesGcmOpenSync } from "../crypto/primitives";
import {
  decode, encode, hash, open, random, seal, sign, validatePublic, verify,
  type Device, type Packet, type PublicDevice,
} from "./crypto";

const LEASE_MS = 4 * 60 * 60_000;
const REQUEST_MS = 30 * 60_000;
const EMERGENCY_MS = 5 * 60_000;
const MAX_BYTES = 16 * 1024 * 1024;
const DOMAIN = "sealed/vault/1/";
const MANIFEST = DOMAIN + "manifest";
const REQUEST = DOMAIN + "request";
const VOTE = DOMAIN + "vote";
const WITHDRAW = DOMAIN + "withdraw";

export interface Vault {
  type: "sealed-vault";
  version: 1;
  id: string;
  revision: number;
  parent: string | null;
  owner: PublicDevice;
  holders: PublicDevice[];
  threshold: number;
  circle: boolean;
  leaseUntil: number | null;
  hold: boolean;
  createdAt: number;
  updatedAt: number;
  emergency: PublicDevice | null;
  epoch: string;
  nonce: string;
  ciphertext: string;
  shares: Packet[];
  /** Signed Signal metadata. No earlier revisions are erased on retirement. */
  transition?: string;
  empty?: true;
  retired?: true;
  signature: string;
}

interface Roster {
  holders: PublicDevice[];
  emergency: PublicDevice | null;
}
/** Offline packet readers only import the original request discriminant. */
export type VaultRequest = LibraryRequest & { type: "sealed-request"; change?: never };
export interface LibraryRequest {
  type: "sealed-request" | "sealed-library-change-v1";
  change?: LibraryChange;
  id: string;
  vaultId: string;
  manifest: string;
  requester: PublicDevice;
  purpose: string;
  action: "open" | "renew" | "rotate" | "recover";
  rotation: Roster | null;
  createdAt: number;
  expiresAt: number;
  signature: string;
}
export interface VaultVote {
  type: "sealed-vote";
  requestId: string;
  vaultId: string;
  intent: string;
  voter: string;
  approved: boolean;
  at: number;
  release: Packet | null;
  signature: string;
}
export interface VaultWithdrawal {
  type: "sealed-withdrawal";
  requestId: string;
  vaultId: string;
  intent: string;
  requester: string;
  at: number;
  signature: string;
}

function requireRule(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("Vault: " + message);
}

function time() {
  const now = Date.now();
  requireRule(Number.isSafeInteger(now) && now > 0, "clock unavailable");
  return now;
}

function roster(owner: PublicDevice, r: Roster, threshold: number, circle: boolean): void {
  validatePublic(owner);
  requireRule(Array.isArray(r.holders) && r.holders.length <= 30 && Number.isInteger(threshold) &&
    threshold >= (circle ? 3 : 2) && threshold <= r.holders.length, "invalid threshold or group size");
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const holder of r.holders) {
    validatePublic(holder);
    for (const key of [holder.agreement, holder.kem, holder.signing]) {
      requireRule(!keys.has(key), "each custodian must be distinct");
      keys.add(key);
    }
    ids.add(holder.id);
  }
  requireRule(ids.has(owner.id), "include the owner in the group");
  if (r.emergency !== null) {
    validatePublic(r.emergency);
    requireRule(r.emergency.id !== owner.id && ids.has(r.emergency.id), "emergency officer must be another custodian");
  }
}

// Copy public keys before yielding so no caller can redirect a pending rekey.
function copyRoster(group: Roster): Roster {
  return {
    holders: group.holders.map(holder => ({ ...holder })),
    emergency: group.emergency && { ...group.emergency },
  };
}

function shareContext(id: string, epoch: string): string {
  return DOMAIN + "share/" + id + "/" + epoch;
}

function issue(owner: Device, body: Omit<Vault, "signature">): Vault {
  return { ...body, signature: sign(owner, MANIFEST, body) };
}

/** The owner becomes a dealer again on explicit rekey. This is not a zero-knowledge refresh. */
async function encryptRevision(
  owner: Device, group: Roster, threshold: number, bytes: Uint8Array,
  circle: boolean, previous?: Vault, renew = false,
  change?: { transition: string; empty: boolean; retired: boolean },
): Promise<Vault> {
  roster(owner.public, group, threshold, circle);
  const { holders, emergency } = copyRoster(group);
  requireRule(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= MAX_BYTES, "select a file of 1 byte to 16 MiB");
  const now = time();
  const id = previous?.id ?? encode(random(24));
  const epoch = encode(random(24));
  const context = shareContext(id, epoch);
  const aad = new TextEncoder().encode(context);
  const nonce = random(12);
  const key = random(32);
  // Circle adds a separate owner-only layer. A threshold of non-owner
  // custodians alone cannot supply the inner key. Never share the payload key in clear.
  const ownerKey = circle ? random(32) : null;
  let parts: Uint8Array[] = [];
  let inner: Uint8Array | undefined;
  try {
    inner = ownerKey ? aesGcmSealSync(ownerKey, nonce, bytes, aad) : undefined;
    const ciphertext = encode(aesGcmSealSync(key, nonce, inner ?? bytes, aad));
    parts = await split(key, holders.length, threshold);
    const shares = holders.map((holder, i) => {
      const part = parts[i]!;
      if (!ownerKey || holder.id !== owner.public.id) return seal(owner, holder, context, part);
      const combined = new Uint8Array(part.length + ownerKey.length);
      try {
        combined.set(part);
        combined.set(ownerKey, part.length);
        return seal(owner, holder, context, combined);
      } finally { combined.fill(0); }
    });
    return issue(owner, {
      type: "sealed-vault", version: 1, id, epoch,
      revision: (previous?.revision ?? 0) + 1,
      parent: previous ? hash(previous) : null,
      owner: owner.public, holders, threshold, circle,
      leaseUntil: circle ? (previous && !renew ? previous.leaseUntil : now + LEASE_MS) : null,
      hold: previous?.hold ?? false, createdAt: previous?.createdAt ?? now, updatedAt: now,
      ...(change ? { transition: change.transition } : {}),
      ...((change?.empty ?? previous?.empty) ? { empty: true } : {}),
      ...(change?.retired ? { retired: true } : {}),
      emergency, nonce: encode(nonce), ciphertext, shares,
    });
  } finally {
    key.fill(0);
    ownerKey?.fill(0);
    for (const part of parts) part.fill(0);
    inner?.fill(0);
  }
}

export async function createVault(
  owner: Device, holders: PublicDevice[], threshold: number, bytes: Uint8Array,
  options: { circle?: boolean; emergency?: PublicDevice } = {},
): Promise<Vault> {
  return encryptRevision(owner, { holders: [...holders], emergency: options.emergency ?? null },
    threshold, bytes, options.circle ?? false);
}

/** On first import, owner must come from the trusted directory, never from this file. */
export function verifyVault(v: Vault, owner: PublicDevice, previous?: Vault, lastSeen = 0): void {
  const now = time();
  validatePublic(owner);
  requireRule(v.type === "sealed-vault" && v.version === 1 && owner.id === v.owner.id, "unexpected owner or version");
  requireRule(Number.isSafeInteger(lastSeen) && now >= lastSeen &&
    Number.isSafeInteger(v.createdAt) && Number.isSafeInteger(v.updatedAt) && v.createdAt > 0 &&
    v.createdAt <= v.updatedAt && v.updatedAt <= now, "clock moved backwards");
  requireRule(typeof v.hold === "boolean" && typeof v.circle === "boolean" &&
    Number.isSafeInteger(v.revision) && v.revision > 0 &&
    (v.revision === 1 ? v.parent === null : typeof v.parent === "string") &&
    (v.circle ? v.leaseUntil !== null && Number.isSafeInteger(v.leaseUntil) && v.leaseUntil > v.createdAt &&
      v.leaseUntil <= v.updatedAt + LEASE_MS : v.leaseUntil === null), "invalid policy");
  requireRule(typeof v.ciphertext === "string" && v.ciphertext.length <= Math.ceil((MAX_BYTES + 32) * 4 / 3) + 2 &&
    decode(v.nonce).length === 12 && decode(v.id).length === 24 && decode(v.epoch).length === 24, "invalid packet");
  requireRule((v.transition === undefined || decode(v.transition).length === 48) &&
    (v.empty === undefined || v.empty === true) &&
    (v.retired === undefined || (v.retired === true && v.empty && v.transition && !v.hold)), "invalid retirement");
  roster(v.owner, v, v.threshold, v.circle);
  requireRule(Array.isArray(v.shares) && v.shares.length === v.holders.length && v.shares.every((s, i) =>
    s.sender === owner.id && s.recipient === v.holders[i]!.id), "incorrect share assignment");
  const { signature, ...body } = v;
  requireRule(verify(owner, MANIFEST, body, signature), "invalid owner signature");
  if (previous) {
    const before = hash(previous);
    requireRule(v.id === previous.id && v.owner.id === previous.owner.id &&
      (hash(v) === before || (!previous.retired && !v.transition && !v.retired && v.empty === previous.empty && v.parent === before && v.revision === previous.revision + 1 &&
        v.updatedAt >= previous.updatedAt && v.createdAt === previous.createdAt &&
        v.circle === previous.circle && v.threshold === previous.threshold)), "stale or forked revision");
  }
}

function validateIntent(v: Vault, r: Omit<LibraryRequest, "signature">, requester: PublicDevice, now: number, library = false): void {
  validatePublic(requester);
  validatePublic(r.requester);
  const change = r.type === "sealed-library-change-v1";
  requireRule(!v.retired && (change ? library && !v.hold && r.change && r.action === "rotate" :
    r.type === "sealed-request" && r.change === undefined), "unexpected request type or retired vault");
  requireRule(r.vaultId === v.id && r.manifest === hash(v) &&
    requester.id === r.requester.id && decode(r.id).length === 24, "requester or revision mismatch");
  requireRule(typeof r.purpose === "string" && r.purpose.trim().length > 0 &&
    r.purpose.length <= 160 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(r.purpose),
    "specify a purpose without control characters");
  requireRule(["open", "renew", "rotate", "recover"].includes(r.action), "unknown action");
  requireRule(Number.isSafeInteger(r.createdAt) && r.createdAt >= v.updatedAt &&
    r.createdAt <= now && Number.isSafeInteger(r.expiresAt) &&
    (r.action === "open" ? [5, 15, 30].includes((r.expiresAt - r.createdAt) / 60000) :
      r.expiresAt === r.createdAt + (r.action === "recover" ? EMERGENCY_MS : REQUEST_MS)) &&
    now < r.expiresAt, "request expired or invalid time");
  if (r.action !== "open") requireRule(requester.id === v.owner.id, "owner request required");
  if (r.action === "renew") requireRule(v.circle, "only a Circle Vault has a lease");
  if (r.action === "recover") requireRule(v.emergency !== null, "no emergency officer");
  if (change && r.change?.kind !== "policy") {
    requireRule(r.rotation === null, "unexpected roster");
    const patch = r.change;
    requireRule(patch && (patch.kind === "retire" ? v.empty === true :
      patch.kind === "files" && Number.isInteger(patch.additions) && Number.isInteger(patch.removals) &&
      patch.additions >= 0 && patch.additions <= 256 && patch.removals >= 0 && patch.removals <= 256 &&
      patch.removals + patch.additions > 0 && decode(patch.commitment).length === 48), "invalid library change");
  } else if (r.action === "rotate") {
    requireRule(r.rotation, "specify the replacement group");
    roster(v.owner, r.rotation, r.change?.kind === "policy" ? r.change.threshold : v.threshold, v.circle);
  } else requireRule(r.rotation === null, "unexpected replacement group");
  if (r.action === "open" || r.action === "rotate") {
    requireRule(v.leaseUntil === null || now < v.leaseUntil, "lease expired");
  }
}

export function requestVault(
  v: Vault, requester: Device, purpose: string, action: VaultRequest["action"] = "open", rotation?: Roster, readMinutes: 5 | 15 | 30 = 30,
): VaultRequest {
  verifyVault(v, v.owner);
  const createdAt = time();
  const body: Omit<VaultRequest, "signature"> = {
    type: "sealed-request", id: encode(random(24)), vaultId: v.id, manifest: hash(v),
    action, purpose: purpose.trim(), requester: requester.public, rotation: rotation ?? null,
    createdAt, expiresAt: createdAt + (action === "open" ? readMinutes * 60000 : action === "recover" ? EMERGENCY_MS : REQUEST_MS),
  };
  validateIntent(v, body, requester.public, createdAt);
  return { ...body, signature: sign(requester, REQUEST, body) };
}

/** Distinct request type. Unaware clients reject it instead of displaying it as an ordinary rotation. */
export function requestLibraryChange(v: Vault, owner: Device, purpose: string, change: LibraryChange, rotation?: Roster): LibraryRequest {
  verifyVault(v, owner.public);
  const createdAt = time();
  const body: Omit<LibraryRequest, "signature"> = {
    type: "sealed-library-change-v1", id: encode(random(24)), vaultId: v.id, manifest: hash(v),
    requester: owner.public, purpose: purpose.trim(), action: "rotate", change: { ...change },
    rotation: rotation ? copyRoster(rotation) : null, createdAt, expiresAt: createdAt + REQUEST_MS,
  };
  validateIntent(v, body, owner.public, createdAt, true);
  return { ...body, signature: sign(owner, REQUEST, body) };
}

export function verifyRequest(v: Vault, r: LibraryRequest, requester: PublicDevice, library = false): void {
  verifyVault(v, v.owner);
  const { signature, ...body } = r;
  validateIntent(v, body, requester, time(), library);
  requireRule(verify(requester, REQUEST, body, signature), "invalid request signature");
}

export function voteVault(v: Vault, r: LibraryRequest, requester: PublicDevice, holder: Device, approve: boolean, library = false): VaultVote {
  verifyRequest(v, r, requester, library);
  const index = v.holders.findIndex((device) => device.id === holder.public.id);
  requireRule(index !== -1 && typeof approve === "boolean", "invalid custodian or decision");
  const intent = hash(r);
  let release: Packet | null = null;
  if (approve) {
    const share = open(holder, v.owner, shareContext(v.id, v.epoch), v.shares[index]!);
    try { release = seal(holder, requester, DOMAIN + "grant/" + intent, share); }
    finally { share.fill(0); }
  }
  const body: Omit<VaultVote, "signature"> = {
    type: "sealed-vote", requestId: r.id, vaultId: v.id, intent, approved: approve,
    voter: holder.public.id, at: time(), release,
  };
  requireRule(body.at >= r.createdAt && body.at < r.expiresAt &&
    ((r.action !== "open" && r.action !== "rotate") || v.leaseUntil === null || body.at < v.leaseUntil),
    "expired decision");
  return { ...body, signature: sign(holder, VOTE, body) };
}

function checkedVoter(v: Vault, r: LibraryRequest, vote: VaultVote, now: number): PublicDevice {
  const { signature, ...body } = vote;
  const holder = v.holders.find(d => d.id === vote.voter);
  requireRule(holder && vote.type === "sealed-vote" && vote.requestId === r.id && vote.vaultId === v.id &&
    vote.intent === hash(r) && typeof vote.approved === "boolean" &&
    Number.isSafeInteger(vote.at) && vote.at >= r.createdAt && vote.at <= now &&
    vote.at < r.expiresAt, "wrong or stale vote");
  requireRule(vote.approved ? vote.release?.sender === holder.id &&
    vote.release.recipient === r.requester.id : vote.release === null, "invalid release");
  requireRule(verify(holder, VOTE, body, signature), "invalid vote signature");
  return holder;
}

export function verifyVote(v: Vault, r: LibraryRequest, vote: VaultVote, library = false): void {
  verifyRequest(v, r, r.requester, library);
  checkedVoter(v, r, vote, time());
}

export function withdrawVault(v: Vault, r: LibraryRequest, requester: Device, library = false): VaultWithdrawal {
  verifyRequest(v, r, requester.public, library);
  const body: Omit<VaultWithdrawal, "signature"> = {
    type: "sealed-withdrawal", requestId: r.id, vaultId: v.id, requester: requester.public.id,
    intent: hash(r), at: time(),
  };
  return { ...body, signature: sign(requester, WITHDRAW, body) };
}

export function verifyWithdrawal(v: Vault, r: LibraryRequest, withdrawal: VaultWithdrawal, library = false): void {
  verifyRequest(v, r, r.requester, library);
  const { signature, ...body } = withdrawal;
  requireRule(body.type === "sealed-withdrawal" && body.requestId === r.id && body.vaultId === v.id &&
    body.requester === r.requester.id && body.intent === hash(r) && Number.isSafeInteger(body.at) &&
    body.at >= r.createdAt && body.at <= time() && verify(r.requester, WITHDRAW, body, signature), "invalid withdrawal");
}

async function releaseBytes(
  v: Vault, r: LibraryRequest, requester: Device, votes: VaultVote[], withdrawals: VaultWithdrawal[], library = false,
): Promise<Uint8Array> {
  verifyRequest(v, r, requester.public, library);
  requireRule(Array.isArray(withdrawals) && withdrawals.length === 0, "request withdrawn");
  requireRule(Array.isArray(votes) && votes.length >= v.threshold && votes.length <= v.holders.length, "quorum required");
  const now = time();
  const voters = new Set<string>();
  const identities = votes.map((vote) => {
    const voter = checkedVoter(v, r, vote, now);
    requireRule(vote.approved, "request denied");
    requireRule(!voters.has(voter.id), "duplicate decision");
    voters.add(voter.id);
    return voter;
  });
  if (v.circle || r.action !== "open") requireRule(voters.has(v.owner.id), "owner vote required");
  if (r.action === "recover") requireRule(v.emergency && voters.has(v.emergency.id), "emergency officer vote required");

  const pieces: Uint8Array[] = [];
  let ownerKey: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  let inner: Uint8Array | undefined;
  const context = DOMAIN + "grant/" + hash(r);
  try {
    for (const [i, vote] of votes.entries()) {
      const holder = identities[i]!;
      const released = open(requester, holder, context, vote.release!);
      try {
        const ownerPart = v.circle && holder.id === v.owner.id;
        requireRule(released.length === (ownerPart ? 65 : 33), "bad share size");
        pieces.push(released.slice(0, 33));
        if (ownerPart) ownerKey = released.slice(33);
      } finally { released.fill(0); }
    }
    key = await combine(pieces);
    // The async boundary can cross the expiry instant or race a cancellation.
    const after = time();
    requireRule(after >= now && !withdrawals.length && after < r.expiresAt &&
      ((r.action !== "open" && r.action !== "rotate") || v.leaseUntil === null || after < v.leaseUntil),
      "request or lease ended");
    const aad = new TextEncoder().encode(shareContext(v.id, v.epoch));
    const nonce = decode(v.nonce);
    const out = aesGcmOpenSync(key, nonce, decode(v.ciphertext), aad);
    if (!v.circle) return out;
    inner = out;
    requireRule(ownerKey, "missing owner material");
    return aesGcmOpenSync(ownerKey, nonce, inner, aad);
  } finally {
    for (const piece of pieces) piece.fill(0);
    ownerKey?.fill(0);
    inner?.fill(0);
    key?.fill(0);
  }
}

/** An emergency recovery is a separate five-minute, owner-only read. It cannot extend the lease. */
export async function openVault(
  v: Vault, r: LibraryRequest, requester: Device, votes: VaultVote[], withdrawals: VaultWithdrawal[] = [],
): Promise<Uint8Array> {
  requireRule(r.action === "open" || r.action === "recover", "not an access request");
  return releaseBytes(v, r, requester, votes, withdrawals);
}

export async function renewVault(
  v: Vault, r: LibraryRequest, owner: Device, votes: VaultVote[], withdrawals: VaultWithdrawal[] = [],
): Promise<Vault> {
  requireRule(r.action === "renew", "renewal request required");
  const roster = copyRoster(v);
  const bytes = await releaseBytes(v, r, owner, votes, withdrawals);
  try { return await encryptRevision(owner, roster, v.threshold, bytes, true, v, true); }
  finally { bytes.fill(0); }
}

/** Incoming device keys and emergency role are signed in the request before anyone votes. */
export async function rotateVault(
  v: Vault, r: LibraryRequest, owner: Device, votes: VaultVote[], holders: PublicDevice[],
  withdrawals: VaultWithdrawal[] = [],
): Promise<Vault> {
  requireRule(r.action === "rotate" && r.rotation && hash(r.rotation.holders) === hash(holders), "replacement group mismatch");
  const roster = copyRoster(r.rotation);
  const bytes = await releaseBytes(v, r, owner, votes, withdrawals);
  try { return await encryptRevision(owner, roster, v.threshold, bytes, v.circle, v); }
  finally { bytes.fill(0); }
}

/** A hold changes no key. Preserve old ciphertext and revisions in the records system. */
export function setVaultHold(v: Vault, owner: Device, hold: boolean): Vault {
  verifyVault(v, owner.public);
  requireRule(!v.retired && typeof hold === "boolean" && hold !== v.hold, "hold is already in this state");
  const { signature: _old, transition: _prior, ...body } = v;
  return issue(owner, { ...body, revision: v.revision + 1, updatedAt: time(), hold, parent: hash(v) });
}

/** Verify the old quorum at the signed revision time without ever exposing its shares. */
export function verifyLibraryRevision(previous: Vault, next: Vault, request: LibraryRequest, votes: VaultVote[]) {
  verifyVault(previous, previous.owner);
  verifyVault(next, previous.owner);
  const { signature, ...body } = request;
  const change = request.change;
  requireRule(change && request.type === "sealed-library-change-v1" &&
    verify(previous.owner, REQUEST, body, signature), "invalid change signature");
  validateIntent(previous, body, previous.owner, next.updatedAt, true);
  const target = request.rotation ?? previous;
  requireRule(next.id === previous.id && next.revision === previous.revision + 1 && next.parent === hash(previous) &&
    next.transition === hash(request) && next.createdAt === previous.createdAt && next.epoch !== previous.epoch &&
    next.leaseUntil === previous.leaseUntil && next.circle === previous.circle && !next.hold &&
    next.threshold === (change.kind === "policy" ? change.threshold : previous.threshold) &&
    hash(next.holders) === hash(target.holders) && hash(next.emergency) === hash(target.emergency) &&
    Boolean(next.retired) === (change.kind === "retire") &&
    (change.kind === "files" || next.empty === previous.empty), "revision differs from the approved change");
  requireRule(Array.isArray(votes) && votes.length >= previous.threshold && votes.length <= previous.holders.length,
    "original quorum required");
  const seen = new Set<string>();
  for (const vote of votes) {
    const voter = checkedVoter(previous, request, vote, next.updatedAt);
    requireRule(vote.approved && !seen.has(voter.id), "denied or duplicate decision");
    seen.add(voter.id);
  }
  requireRule(seen.has(previous.owner.id), "owner vote required");
}

/** The Signal editor is a constrained transformation. No plaintext is returned to the caller. */
export async function applyLibraryChange(
  v: Vault, r: LibraryRequest, owner: Device, votes: VaultVote[], withdrawals: VaultWithdrawal[] = [], patch?: LibraryPatch,
): Promise<Vault> {
  requireRule(r.type === "sealed-library-change-v1" && r.change, "signed library change required");
  const change = { ...r.change };
  const transition = hash(r);
  const group = copyRoster(r.rotation ?? v);
  const bytes = await releaseBytes(v, r, owner, votes, withdrawals, true);
  try {
    const result = changeLibraryBytes(bytes, change, patch);
    try {
      const next = await encryptRevision(owner, group, change.kind === "policy" ? change.threshold : v.threshold,
        result.bytes, v.circle, v, false, { transition, empty: result.empty, retired: change.kind === "retire" });
      verifyLibraryRevision(v, next, r, votes);
      requireRule(!withdrawals.length && time() < r.expiresAt && (v.leaseUntil === null || time() < v.leaseUntil), "change expired");
      return next;
    } finally { result.bytes.fill(0); }
  } finally { bytes.fill(0); }
}
