/**
 * Encrypt-then-erasure placement. Ciphertext is split into k-of-n shards across
 * independent failure domains. Two copies in one domain never count as two shards.
 */
import { concat, fromUtf8, toB64url, utf8 } from "../bytes";
import { sha256 } from "../crypto/primitives";
import { ReedSolomon } from "../fec/rs";
import type { PlacementKind, PlacementManifest, PlacementSlot } from "./contracts";
import {
  DEFAULT_PLACEMENT,
  MAX_DEVICE_SHARDS,
  MAX_PLACEMENT_N,
  MAX_SITES,
  PLACEMENT_STRIPE_BYTES,
  SHARD_LIFECYCLE_DAYS,
  SIGNAL_CONTRACT_VERSION,
} from "./limits";

export interface PlacementDestination {
  kind: PlacementKind;
  domain: string;
}

export interface EncodedPlacement {
  manifest: PlacementManifest;
  shards: Uint8Array[];
}

export interface RecoveredShard {
  index: number;
  bytes: Uint8Array;
}

function digestOf(bytes: Uint8Array): string {
  return toB64url(sha256(bytes));
}

export function defaultDestinations(opts: {
  siteA: string;
  siteB: string;
  deviceDomain?: string;
}): PlacementDestination[] {
  const dest: PlacementDestination[] = [
    { kind: "site", domain: opts.siteA },
    { kind: "site", domain: opts.siteB },
  ];
  if (opts.deviceDomain) dest.push({ kind: "device", domain: opts.deviceDomain });
  return dest;
}

export function assertIndependentPlacement(destinations: readonly PlacementDestination[], k: number, n: number): void {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 2 || n > MAX_PLACEMENT_N || k < 1 || k >= n) {
    throw new Error("invalid placement threshold");
  }
  if (destinations.length !== n) throw new Error("placement destinations must match n");
  const sites = destinations.filter((d) => d.kind === "site");
  const devices = destinations.filter((d) => d.kind === "device");
  if (sites.length > MAX_SITES || devices.length > MAX_DEVICE_SHARDS) throw new Error("too many placement slots");
  const domains = new Set(destinations.map((d) => d.domain));
  if (domains.size !== destinations.length) throw new Error("placement-domain");
  if (domains.size < k) throw new Error("placement-domain");
  if (sites.length < 2 && devices.length === 0) throw new Error("placement-domain");
}

export function encodePlacement(
  ciphertext: Uint8Array,
  destinations: readonly PlacementDestination[],
  opts: {
    transferId: string;
    k?: number;
    n?: number;
    accessExpires: number;
    hold?: boolean;
    revision?: number;
    stripeBytes?: number;
  },
): EncodedPlacement {
  const k = opts.k ?? DEFAULT_PLACEMENT.k;
  const n = opts.n ?? destinations.length;
  assertIndependentPlacement(destinations, k, n);
  const stripe = opts.stripeBytes ?? PLACEMENT_STRIPE_BYTES;
  if (stripe % k !== 0) throw new Error("stripe size must be a multiple of k");
  const padded = Math.ceil(ciphertext.length / k) * k;
  const paddedBytes = new Uint8Array(padded);
  paddedBytes.set(ciphertext);
  const rs = new ReedSolomon(n, k);
  const shards = Array.from({ length: n }, () => new Uint8Array((padded / k) * 1));
  // Each shard holds one byte per stripe, so length = padded / k.
  const shardLen = padded / k;
  for (let i = 0; i < n; i++) shards[i] = new Uint8Array(shardLen);
  for (let off = 0, row = 0; off < padded; off += k, row++) {
    const cw = rs.encode(paddedBytes.subarray(off, off + k));
    for (let i = 0; i < n; i++) shards[i]![row] = cw[i]!;
  }
  const slots: PlacementSlot[] = destinations.map((d, index) => ({
    index,
    kind: d.kind,
    domain: d.domain,
    digest: digestOf(shards[index]!),
    bytes: shards[index]!.length,
  }));
  const physicalExpires = opts.accessExpires + SHARD_LIFECYCLE_DAYS * 86400;
  const body = {
    version: SIGNAL_CONTRACT_VERSION,
    transferId: opts.transferId,
    k,
    n,
    stripeBytes: stripe,
    originalBytes: ciphertext.length,
    paddedBytes: padded,
    slots,
    hold: Boolean(opts.hold),
    accessExpires: opts.accessExpires,
    physicalExpires,
    revision: opts.revision ?? 1,
  };
  return {
    manifest: { ...body, digest: digestOf(utf8(JSON.stringify(body))) },
    shards,
  };
}

export function recoverPlacement(manifest: PlacementManifest, recovered: readonly RecoveredShard[]): Uint8Array {
  if (manifest.version !== SIGNAL_CONTRACT_VERSION) throw new Error("unsupported placement");
  if (manifest.k >= manifest.n) throw new Error("invalid placement threshold");
  const present = new Map<number, Uint8Array>();
  for (const shard of recovered) {
    const slot = manifest.slots.find((s) => s.index === shard.index);
    if (!slot) throw new Error("unknown shard");
    if (digestOf(shard.bytes) !== slot.digest) throw new Error("corrupt shard");
    present.set(shard.index, shard.bytes);
  }
  if (present.size < manifest.k) throw new Error("insufficient-shards");
  const domains = new Set(
    [...present.keys()].map((i) => manifest.slots.find((s) => s.index === i)!.domain),
  );
  if (domains.size < manifest.k) throw new Error("placement-domain");
  const rs = new ReedSolomon(manifest.n, manifest.k);
  const shardLen = manifest.paddedBytes / manifest.k;
  const out = new Uint8Array(manifest.paddedBytes);
  for (let row = 0; row < shardLen; row++) {
    const cw = new Uint8Array(manifest.n);
    const erasures: number[] = [];
    for (let i = 0; i < manifest.n; i++) {
      const shard = present.get(i);
      if (!shard) {
        erasures.push(i);
        continue;
      }
      if (shard.length !== shardLen) throw new Error("corrupt shard");
      cw[i] = shard[row]!;
    }
    const data = rs.decode(cw, erasures);
    if (!data) throw new Error("insufficient-shards");
    out.set(data, row * manifest.k);
  }
  return out.subarray(0, manifest.originalBytes);
}

export function missingShards(manifest: PlacementManifest, have: readonly number[]): number[] {
  const present = new Set(have);
  return manifest.slots.filter((s) => !present.has(s.index)).map((s) => s.index);
}

export function placementCounts(manifest: PlacementManifest, have: readonly number[]): { have: number; need: number; total: number } {
  const domains = new Set(
    have
      .map((i) => manifest.slots.find((s) => s.index === i)?.domain)
      .filter((d): d is string => Boolean(d)),
  );
  return { have: domains.size, need: manifest.k, total: new Set(manifest.slots.map((s) => s.domain)).size };
}

export function ciphertextDigest(bytes: Uint8Array): string {
  return digestOf(bytes);
}

export function verifyManifestDigest(manifest: PlacementManifest): void {
  const { digest, ...body } = manifest;
  if (digestOf(utf8(JSON.stringify(body))) !== digest) throw new Error("corrupt placement manifest");
}

/** Rebuilds missing shards from any k surviving fragments. Does not change k, n or domains. */
export function repairPlacement(manifest: PlacementManifest, recovered: readonly RecoveredShard[]): EncodedPlacement {
  const ciphertext = recoverPlacement(manifest, recovered);
  const destinations = manifest.slots.map((s) => ({ kind: s.kind, domain: s.domain }));
  return encodePlacement(ciphertext, destinations, {
    transferId: manifest.transferId,
    k: manifest.k,
    n: manifest.n,
    accessExpires: manifest.accessExpires,
    hold: manifest.hold,
    revision: manifest.revision + 1,
    stripeBytes: manifest.stripeBytes,
  });
}

export interface PlacedObject {
  key: string;
  bytes: Uint8Array;
}

/** Length-prefixes stored transfer objects so a recovered concatenation can be split again. */
export function packPlacedObjects(objects: readonly PlacedObject[]): Uint8Array {
  const sorted = [...objects].sort((a, b) => a.key.localeCompare(b.key));
  const parts: Uint8Array[] = [];
  for (const object of sorted) {
    const key = utf8(object.key);
    const header = new Uint8Array(8);
    const view = new DataView(header.buffer);
    view.setUint32(0, key.length, false);
    view.setUint32(4, object.bytes.length, false);
    parts.push(header, key, object.bytes);
  }
  return concat(...parts);
}

export function unpackPlacedObjects(bytes: Uint8Array): PlacedObject[] {
  const objects: PlacedObject[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new Error("truncated placement pack");
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
    const keyLen = view.getUint32(0, false);
    const dataLen = view.getUint32(4, false);
    offset += 8;
    if (offset + keyLen + dataLen > bytes.length) throw new Error("truncated placement pack");
    objects.push({
      key: fromUtf8(bytes.subarray(offset, offset + keyLen)),
      bytes: bytes.subarray(offset + keyLen, offset + keyLen + dataLen),
    });
    offset += keyLen + dataLen;
  }
  return objects;
}

export function placedObject(objects: readonly PlacedObject[], key: string): Uint8Array {
  const found = objects.find((o) => o.key === key);
  if (!found) throw new Error(`missing placed object ${key}`);
  return found.bytes;
}
