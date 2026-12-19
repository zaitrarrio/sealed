/**
 * Enterprise packet v2. A separate, mandatory-signature suite for enrolled
 * software devices. Pin public IDs independently before accepting a sender.
 * Secret material is exportable: callers must protect Device at rest and
 * serialize only its public member for enrollment. No v1 fallback.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { ml_kem1024 as kem } from "@noble/post-quantum/ml-kem.js";
import { ml_dsa87 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { concat, fromB64url, toB64url, utf8 } from "../bytes";
import { aesGcmOpenSync, aesGcmSealSync, P256, randomBytes } from "../crypto/primitives";

const SUITE = "sealed/enterprise/2/P256+ML-KEM-1024/HKDF-SHA384/AES256-GCM/ML-DSA-87";
const MAX_BYTES = 17 * 1024 * 1024; // 16 MiB file plus application framing
type Keys = { agreement: string; kem: string; signing: string };
export type PublicDevice = Keys & { version: 2; id: string };
export type Device = { public: PublicDevice; secret: Keys };
type Header = {
  version: 2;
  sender: string;
  recipient: string;
  ephemeral: string;
  encapsulation: string;
  nonce: string;
};
export type Packet = Header & { ciphertext: string; signature: string };

function requireValid(ok: boolean): asserts ok {
  if (!ok) throw new Error("Invalid enterprise material");
}

export function random(n: number): Uint8Array {
  requireValid(Number.isSafeInteger(n) && n >= 1 && n <= MAX_BYTES);
  return randomBytes(n);
}

export function encode(bytes: Uint8Array): string {
  requireValid(bytes instanceof Uint8Array);
  if (bytes.length < 8192) return toB64url(bytes);
  // Match base64 triplets at chunk boundaries. Bound string-concatenation
  // memory on phones even when encoding the full encrypted file.
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 12288) {
    const part = bytes.subarray(offset, offset + 12288);
    chunks.push(typeof btoa === "function" ? btoa(String.fromCharCode(...part)) : toB64url(part));
  }
  return chunks.join("").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Only unpadded URL alphabet, with canonical unused bits. */
export function decode(s: string): Uint8Array {
  requireValid(typeof s === "string" && !/[^a-zA-Z0-9_-]/.test(s) && s.length % 4 !== 1);
  const out = fromB64url(s);
  const tail = out.length % 3;
  if (tail) requireValid(s.endsWith(toB64url(out.subarray(-tail))));
  return out;
}

function fixed(s: string, n: number): Uint8Array {
  requireValid(typeof s === "string" && s.length === Math.ceil(n * 4 / 3));
  return decode(s);
}

function exact(v: unknown, keys: string): void {
  requireValid(v !== null && typeof v === "object" && !Array.isArray(v)
    && Object.keys(v).sort().join(" ") === keys
    && keys.split(" ").every(k => Object.hasOwn(v, k)));
}

/** Stable JSON for signatures. Reject values JSON would silently drop. */
function canonical(value: unknown, depth = 0): string {
  requireValid(depth <= 48);
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    requireValid(Number.isFinite(value));
    return JSON.stringify(value);
  }
  requireValid(typeof value === "object");
  if (Array.isArray(value)) {
    requireValid(Object.keys(value).length === value.length);
    return "[" + Array.from(value, v => canonical(v, depth + 1)).join(",") + "]";
  }
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === null || proto === Object.prototype);
  const o = value as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map(k =>
    JSON.stringify(k) + ":" + canonical(o[k], depth + 1)
  ).join(",") + "}";
}

function digest(domain: string, value: unknown): Uint8Array {
  return sha384(utf8(canonical([SUITE, domain, value])));
}

export function hash(value: unknown): string {
  return encode(digest("json", value));
}

function id(keys: Keys): string {
  return encode(digest("device", [keys.agreement, keys.kem, keys.signing]));
}

export function validatePublic(d: PublicDevice): void {
  exact(d, "agreement id kem signing version");
  requireValid(d.version === 2 && P256.isValidPublicKey(fixed(d.agreement, 65)));
  fixed(d.kem, 1568);
  fixed(d.signing, 2592);
  requireValid(d.id === id(d));
}

export function newDevice(): Device {
  const agreement = P256.randomSecretKey();
  const k = kem.keygen();
  const s = dsa.keygen();
  try {
    const pub = { agreement: encode(P256.publicKey(agreement)), kem: encode(k.publicKey), signing: encode(s.publicKey) };
    return {
      public: { version: 2, id: id(pub), ...pub },
      secret: { agreement: encode(agreement), kem: encode(k.secretKey), signing: encode(s.secretKey) },
    };
  } finally {
    agreement.fill(0);
    k.secretKey.fill(0);
    s.secretKey.fill(0);
  }
}

/** Check an imported local keyring before activating it. */
export function validateDevice(d: Device): void {
  exact(d, "public secret");
  exact(d.secret, "agreement kem signing");
  validatePublic(d.public);
  const a = fixed(d.secret.agreement, 32);
  const k = fixed(d.secret.kem, 3168);
  const s = fixed(d.secret.signing, 4896);
  try {
    requireValid(encode(P256.publicKey(a)) === d.public.agreement
      && encode(kem.getPublicKey(k)) === d.public.kem
      && encode(dsa.getPublicKey(s)) === d.public.signing);
  } finally {
    a.fill(0);
    k.fill(0);
    s.fill(0);
  }
}

function scope(context: string): string {
  requireValid(typeof context === "string" && context.length > 0 && context.length <= 4096);
  return context;
}

function makeSignature(d: Device, message: Uint8Array): string {
  const key = fixed(d.secret.signing, 4896);
  try {
    const signature = dsa.sign(message, key);
    requireValid(dsa.verify(signature, message, fixed(d.public.signing, 2592)));
    return encode(signature);
  } finally {
    key.fill(0);
  }
}

export function sign(d: Device, context: string, value: unknown): string {
  validatePublic(d.public);
  return makeSignature(d, digest("statement", [d.public.id, scope(context), value]));
}

export function verify(d: PublicDevice, context: string, value: unknown, signature: string): boolean {
  try {
    validatePublic(d);
    return dsa.verify(fixed(signature, 4627), digest("statement", [d.id, scope(context), value]), fixed(d.signing, 2592));
  } catch {
    return false;
  }
}

function derive(dh: Uint8Array, pq: Uint8Array, transcript: Uint8Array): Uint8Array {
  const ikm = concat(dh, pq); // fixed-length 32 + 32
  try {
    return hkdf(sha384, ikm, transcript, utf8(SUITE + "/packet-key"), 32);
  } finally {
    ikm.fill(0);
    dh.fill(0);
    pq.fill(0);
  }
}

// Packet signatures have their own domain, inaccessible via the statement API.
function signedPacket(transcript: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  return concat(utf8(SUITE + "/packet-signature"), transcript, sha384(ciphertext));
}

export function seal(d: Device, to: PublicDevice, context: string, bytes: Uint8Array): Packet {
  validatePublic(d.public);
  validatePublic(to);
  scope(context);
  requireValid(bytes instanceof Uint8Array && bytes.length <= MAX_BYTES);
  const secret = P256.randomSecretKey();
  const nonce = random(12);
  let key: Uint8Array | undefined;
  try {
    const { cipherText, sharedSecret } = kem.encapsulate(fixed(to.kem, 1568));
    const header: Header = {
      version: 2, sender: d.public.id, recipient: to.id, ephemeral: encode(P256.publicKey(secret)),
      encapsulation: encode(cipherText), nonce: encode(nonce),
    };
    const transcript = digest("header", [context, header]);
    key = derive(P256.dh(secret, fixed(to.agreement, 65)), sharedSecret, transcript);
    const ciphertext = aesGcmSealSync(key, nonce, bytes, transcript);
    return { ...header, ciphertext: encode(ciphertext), signature: makeSignature(d, signedPacket(transcript, ciphertext)) };
  } finally {
    secret.fill(0);
    key?.fill(0);
  }
}

export function open(d: Device, from: PublicDevice, context: string, p: Packet): Uint8Array {
  validatePublic(d.public);
  validatePublic(from);
  exact(p, "ciphertext encapsulation ephemeral nonce recipient sender signature version");
  requireValid(p.version === 2 && p.sender === from.id && p.recipient === d.public.id);
  const { ciphertext: body, signature, ...header } = p;
  requireValid(typeof body === "string" && body.length <= Math.ceil((MAX_BYTES + 16) * 4 / 3));
  const nonce = fixed(header.nonce, 12);
  const ephemeral = fixed(header.ephemeral, 65);
  const ct = fixed(header.encapsulation, 1568);
  const ciphertext = decode(body);
  requireValid(ciphertext.length >= 16 && P256.isValidPublicKey(ephemeral));
  const transcript = digest("header", [scope(context), header]);
  requireValid(dsa.verify(fixed(signature, 4627), signedPacket(transcript, ciphertext), fixed(from.signing, 2592)));
  const secret = fixed(d.secret.agreement, 32);
  const sk = fixed(d.secret.kem, 3168);
  let key: Uint8Array | undefined;
  try {
    key = derive(P256.dh(secret, ephemeral), kem.decapsulate(ct, sk), transcript);
    return aesGcmOpenSync(key, nonce, ciphertext, transcript);
  } finally {
    secret.fill(0);
    sk.fill(0);
    key?.fill(0);
  }
}
