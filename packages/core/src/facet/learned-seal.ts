/**
 * Key material that rides beside a T5 fountain. The 64-byte stream descriptor holds the length and hash;
 * this blob is split across the other descriptor packets so a receiver can open the Sealed envelope.
 */
import { fromUtf8, utf8 } from "../bytes";

export interface LearnedSeal {
  mode: "broadcast" | "airgap";
  /** 4 bytes, the same stream id the Air-gap SAS and the broadcast signature are computed over. */
  streamId: Uint8Array;
  /** Broadcast: the content key in the clear. */
  cek?: Uint8Array;
  /** Air-gap: sender agreement public key and the HPKE wrap of the content key. */
  senderPublicKey?: Uint8Array;
  wrap?: Uint8Array;
  senderLabel?: string;
  publisherFingerprint?: Uint8Array;
  publisherSigningKey?: Uint8Array;
  signature?: Uint8Array;
  manifestDigest?: Uint8Array;
}

const VERSION = 1;

function putU16(out: number[], n: number): void {
  out.push((n >> 8) & 0xff, n & 0xff);
}

function putBytes(out: number[], b: Uint8Array): void {
  putU16(out, b.length);
  for (let i = 0; i < b.length; i++) out.push(b[i] as number);
}

/** Encode a seal. The caller splits the result into 64-byte descriptor packets. */
export function encodeLearnedSeal(seal: LearnedSeal): Uint8Array {
  if (seal.streamId.length !== 4) throw new RangeError("learned seal stream id must be 4 bytes");
  const out: number[] = [VERSION, seal.mode === "airgap" ? 2 : 1];
  for (let i = 0; i < 4; i++) out.push(seal.streamId[i] as number);
  if (seal.mode === "broadcast") {
    if (!seal.cek || seal.cek.length !== 32) throw new RangeError("broadcast seal needs a 32-byte content key");
    for (let i = 0; i < 32; i++) out.push(seal.cek[i] as number);
    const publisher = seal.publisherFingerprint && seal.publisherSigningKey && seal.signature && seal.manifestDigest;
    out.push(publisher ? 1 : 0);
    if (publisher) {
      if (seal.publisherFingerprint!.length !== 32 || seal.manifestDigest!.length !== 32 || seal.signature!.length !== 64) {
        throw new RangeError("broadcast publisher seal fields have the wrong length");
      }
      for (let i = 0; i < 32; i++) out.push(seal.publisherFingerprint![i] as number);
      putBytes(out, seal.publisherSigningKey!);
      for (let i = 0; i < 64; i++) out.push(seal.signature![i] as number);
      for (let i = 0; i < 32; i++) out.push(seal.manifestDigest![i] as number);
    }
  } else {
    if (!seal.senderPublicKey || !seal.wrap) throw new RangeError("air-gap seal needs the sender key and the wrap");
    putBytes(out, seal.senderPublicKey);
    putBytes(out, seal.wrap);
    const label = utf8(seal.senderLabel ?? "");
    if (label.length > 80) throw new RangeError("air-gap sender label is too long");
    out.push(label.length);
    for (let i = 0; i < label.length; i++) out.push(label[i] as number);
  }
  return Uint8Array.from(out);
}

class Cursor {
  constructor(private readonly b: Uint8Array, private i = 0) {}
  get done(): boolean {
    return this.i >= this.b.length;
  }
  u8(): number {
    if (this.i >= this.b.length) throw new RangeError("learned seal truncated");
    return this.b[this.i++] as number;
  }
  bytes(n: number): Uint8Array {
    if (n < 0 || this.i + n > this.b.length) throw new RangeError("learned seal truncated");
    const out = this.b.slice(this.i, this.i + n);
    this.i += n;
    return out;
  }
  u16len(): Uint8Array {
    const n = (this.u8() << 8) | this.u8();
    return this.bytes(n);
  }
}

/** Decode a seal assembled from descriptor packets. Throws if the bytes are not a seal. */
export function decodeLearnedSeal(bytes: Uint8Array): LearnedSeal {
  const c = new Cursor(bytes);
  if (c.u8() !== VERSION) throw new RangeError("unknown learned seal version");
  const modeByte = c.u8();
  const streamId = c.bytes(4);
  if (modeByte === 1) {
    const cek = c.bytes(32);
    const hasPublisher = c.u8() === 1;
    const seal: LearnedSeal = { mode: "broadcast", streamId, cek };
    if (hasPublisher) {
      seal.publisherFingerprint = c.bytes(32);
      seal.publisherSigningKey = c.u16len();
      seal.signature = c.bytes(64);
      seal.manifestDigest = c.bytes(32);
    }
    return seal;
  }
  if (modeByte === 2) {
    const senderPublicKey = c.u16len();
    const wrap = c.u16len();
    const labelLen = c.u8();
    const senderLabel = labelLen > 0 ? fromUtf8(c.bytes(labelLen)) : undefined;
    return { mode: "airgap", streamId, senderPublicKey, wrap, ...(senderLabel ? { senderLabel } : {}) };
  }
  throw new RangeError("unknown learned seal mode");
}

/** Split a seal into descriptor payloads of at most 64 bytes. */
export function chunkLearnedSeal(bytes: Uint8Array, size = 64): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, Math.min(bytes.length, i + size)));
  return out;
}
