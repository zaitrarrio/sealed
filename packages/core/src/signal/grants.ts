/**
 * Signed, scoped, time-limited vault grants. Pairing and pickup never mint these.
 */
import { randomBytes } from "../crypto/primitives";
import { encode, sign, validateDevice, validatePublic, verify, type Device, type PublicDevice } from "../enterprise/crypto";
import type { AccessGrant, GrantPermission } from "./contracts";
import { SIGNAL_CONTRACT_VERSION } from "./limits";

const GRANT = "sealed/signal/grant/1";

export function createAccessGrant(
  issuer: Device,
  opts: {
    vaultId: string;
    requestId: string;
    requester: PublicDevice;
    permission: GrantPermission;
    purpose: string;
    ttlMs?: number;
    now?: number;
  },
): AccessGrant {
  validateDevice(issuer);
  validatePublic(opts.requester);
  const now = opts.now ?? Date.now();
  const body = {
    version: SIGNAL_CONTRACT_VERSION,
    id: encode(randomBytes(16)),
    vaultId: opts.vaultId,
    requestId: opts.requestId,
    requester: opts.requester.id,
    permission: opts.permission,
    purpose: opts.purpose.slice(0, 180),
    expiresAt: now + (opts.ttlMs ?? 30 * 60_000),
  };
  return { ...body, signature: sign(issuer, GRANT, body) };
}

export function verifyAccessGrant(issuer: PublicDevice, grant: AccessGrant, now = Date.now()): void {
  validatePublic(issuer);
  if (grant.version !== SIGNAL_CONTRACT_VERSION) throw new Error("unsupported grant");
  if (grant.expiresAt <= now) throw new Error("expired");
  const { signature, ...body } = grant;
  if (!verify(issuer, GRANT, body, signature)) throw new Error("grant signature");
}

export type GrantDecision = "approve" | "deny" | "withdraw" | "renew" | "replace" | "hold" | "emergency";
