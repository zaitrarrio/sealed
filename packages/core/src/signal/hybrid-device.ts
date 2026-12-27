/**
 * Hybrid device binding and one-time prekeys for Signal private transfers.
 * Hardware protection of the classical agreement key is reported separately from
 * the software post-quantum keys, which cannot live in Secure Enclave or StrongBox.
 */
import {
  encode,
  newDevice,
  sign,
  validateDevice,
  validatePublic,
  verify,
  type Device,
  type PublicDevice,
} from "../enterprise/crypto";
import { randomBytes } from "../crypto/primitives";
import type { HybridBinding, HybridPrekeyPublic } from "./contracts";
import { HYBRID_PREKEY_BUNDLE_BYTES, SIGNAL_CONTRACT_VERSION } from "./limits";

const BIND = "sealed/signal/bind/1";
const PREKEY = "sealed/signal/prekey/1";

export type HybridProtection = HybridBinding["protection"];

export interface HybridPrekeySecret {
  id: string;
  device: Device;
  expires: number;
}

export function createHybridDevice(): Device {
  return newDevice();
}

export function bindHybridDevice(
  device: Device,
  protection: HybridProtection,
  chainFingerprint?: string,
  now = Date.now(),
): HybridBinding {
  validateDevice(device);
  const body = {
    version: SIGNAL_CONTRACT_VERSION,
    device: device.public,
    protection,
    ...(chainFingerprint ? { chainFingerprint } : {}),
    issued: now,
  };
  return { ...body, signature: sign(device, BIND, body) };
}

export function verifyHybridBinding(binding: HybridBinding, now = Date.now()): void {
  validatePublic(binding.device);
  if (binding.version !== SIGNAL_CONTRACT_VERSION) throw new Error("unsupported hybrid binding");
  if (!Number.isSafeInteger(binding.issued) || binding.issued > now + 60_000) throw new Error("hybrid binding time");
  const { signature, ...body } = binding;
  if (!verify(binding.device, BIND, body, signature)) throw new Error("hybrid binding signature");
}

export function generateHybridPrekey(device: Device, ttlMs = 7 * 86_400_000, now = Date.now()): {
  public: HybridPrekeyPublic;
  secret: HybridPrekeySecret;
} {
  validateDevice(device);
  const ephemeral = newDevice();
  const id = encode(randomBytes(8));
  const expires = now + ttlMs;
  const pub = {
    version: SIGNAL_CONTRACT_VERSION,
    id,
    agreement: ephemeral.public.agreement,
    kem: ephemeral.public.kem,
    signing: ephemeral.public.signing,
    deviceId: ephemeral.public.id,
    expires,
  };
  const signature = sign(device, PREKEY, pub);
  const bundle: HybridPrekeyPublic = { ...pub, signature };
  if (JSON.stringify(bundle).length > HYBRID_PREKEY_BUNDLE_BYTES) throw new Error("hybrid prekey exceeds contract size");
  return { public: bundle, secret: { id, device: ephemeral, expires } };
}

export function verifyHybridPrekey(device: PublicDevice, prekey: HybridPrekeyPublic, now = Date.now()): void {
  validatePublic(device);
  if (prekey.version !== SIGNAL_CONTRACT_VERSION || prekey.expires <= now) throw new Error("hybrid prekey expired");
  validatePublic({
    version: 2,
    id: prekey.deviceId,
    agreement: prekey.agreement,
    kem: prekey.kem,
    signing: prekey.signing,
  });
  const { signature, ...body } = prekey;
  if (!verify(device, PREKEY, body, signature)) throw new Error("hybrid prekey signature");
}

/** Recipient view used for sealing: a one-time prekey is itself a valid hybrid device. */
export function recipientFromPrekey(device: PublicDevice, prekey: HybridPrekeyPublic): PublicDevice {
  verifyHybridPrekey(device, prekey);
  return {
    version: 2,
    id: prekey.deviceId,
    agreement: prekey.agreement,
    kem: prekey.kem,
    signing: prekey.signing,
  };
}

export function openerFromPrekey(device: Device, secret: HybridPrekeySecret, prekey: HybridPrekeyPublic): Device {
  if (secret.expires <= Date.now() || secret.id !== prekey.id) throw new Error("hybrid prekey secret expired");
  validateDevice(device);
  validateDevice(secret.device);
  return secret.device;
}
