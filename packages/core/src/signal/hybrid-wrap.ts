/**
 * Signed hybrid wraps of a 32-byte content key. Classical HPKE wraps of the same key are refused.
 */
import { utf8, fromUtf8 } from "../bytes";
import {
  decode,
  encode,
  open,
  seal,
  validatePublic,
  type Device,
  type Packet,
  type PublicDevice,
} from "../enterprise/crypto";
import type { HybridWrap, SignalMode } from "./contracts";
import { CLASSICAL_WRAP_BYTES, HYBRID_WRAP_JSON_BYTES, SIGNAL_CONTRACT_VERSION, SIGNAL_PRIVATE_POLICY } from "./limits";

export interface HybridWrapContext {
  mode: SignalMode;
  transferId: Uint8Array | string;
  prekeyId?: string | null;
  policy?: string;
  revision?: number;
  expires: number;
}

function transferIdText(id: Uint8Array | string): string {
  return typeof id === "string" ? id : encode(id);
}

export function hybridWrapContext(ctx: HybridWrapContext): string {
  const policy = ctx.policy ?? SIGNAL_PRIVATE_POLICY;
  const revision = ctx.revision ?? 1;
  return [
    "sealed/signal/wrap/2",
    ctx.mode,
    transferIdText(ctx.transferId),
    ctx.prekeyId ?? "-",
    policy,
    String(revision),
    String(ctx.expires),
  ].join("/");
}

export function wrapHybridCek(
  sender: Device,
  recipient: PublicDevice,
  cek: Uint8Array,
  ctx: HybridWrapContext,
): HybridWrap {
  validatePublic(recipient);
  if (cek.length !== 32) throw new Error("CEK must be 32 bytes");
  if (!Number.isSafeInteger(ctx.expires) || ctx.expires <= Date.now()) throw new Error("hybrid wrap expiry");
  const packet = seal(sender, recipient, hybridWrapContext(ctx), cek);
  const wrap: HybridWrap = {
    version: SIGNAL_CONTRACT_VERSION,
    suite: "hybrid-v2",
    mode: ctx.mode,
    transferId: transferIdText(ctx.transferId),
    recipient: recipient.id,
    prekeyId: ctx.prekeyId ?? null,
    policy: ctx.policy ?? SIGNAL_PRIVATE_POLICY,
    revision: ctx.revision ?? 1,
    expires: ctx.expires,
    packet,
  };
  const encoded = encodeHybridWrap(wrap);
  if (encoded.length <= CLASSICAL_WRAP_BYTES) throw new Error("hybrid wrap unexpectedly small");
  if (encoded.length > HYBRID_WRAP_JSON_BYTES) throw new Error("hybrid wrap exceeds contract size");
  return wrap;
}

export function openHybridCek(
  recipient: Device,
  sender: PublicDevice,
  wrap: HybridWrap,
  ctx: HybridWrapContext,
  now = Date.now(),
): Uint8Array {
  if (wrap.version !== SIGNAL_CONTRACT_VERSION || wrap.suite !== "hybrid-v2") throw new Error("downgrade");
  if (wrap.recipient !== recipient.public.id) throw new Error("wrong-recipient");
  if (now >= wrap.expires) throw new Error("expired");
  if (wrap.transferId !== transferIdText(ctx.transferId) || wrap.mode !== ctx.mode) throw new Error("wrong-recipient");
  if ((wrap.prekeyId ?? null) !== (ctx.prekeyId ?? null)) throw new Error("wrong-recipient");
  if (wrap.policy !== (ctx.policy ?? SIGNAL_PRIVATE_POLICY) || wrap.revision !== (ctx.revision ?? 1)) {
    throw new Error("wrong-recipient");
  }
  const cek = open(recipient, sender, hybridWrapContext({ ...ctx, expires: wrap.expires }), wrap.packet);
  if (cek.length !== 32) {
    cek.fill(0);
    throw new Error("hybrid wrap opened to the wrong size");
  }
  return cek;
}

export function encodeHybridWrap(wrap: HybridWrap): Uint8Array {
  return utf8(JSON.stringify(wrap));
}

export function decodeHybridWrap(bytes: Uint8Array): HybridWrap {
  const parsed = JSON.parse(fromUtf8(bytes)) as HybridWrap;
  if (!parsed || parsed.suite !== "hybrid-v2" || parsed.version !== SIGNAL_CONTRACT_VERSION) {
    throw new Error("downgrade");
  }
  return parsed;
}

export function hybridWrapToB64(wrap: HybridWrap): string {
  return encode(encodeHybridWrap(wrap));
}

export function hybridWrapFromB64(value: string): HybridWrap {
  return decodeHybridWrap(decode(value));
}

export function refuseClassicalCopy(bytes: Uint8Array): void {
  if (bytes.length > 0 && bytes.length <= CLASSICAL_WRAP_BYTES) {
    throw new Error("classical-copy-refused");
  }
}
