/**
 * Shared helpers for new private-file hybrid writes. Classical v1 wraps stay
 * available only as legacy readers. Calls remain classical; Broadcast stays public.
 */
import { concat, utf8, fromUtf8 } from "../bytes";
import type { Device, PublicDevice } from "../enterprise/crypto";
import { decode, encode } from "../enterprise/crypto";
import type { HybridOfferFrame } from "./optical-hybrid";
import { chunkSizeForTransport, fragmentHybridMetadata, reassembleHybridMetadata } from "./optical-hybrid";
import { decodeHybridWrap, encodeHybridWrap } from "./hybrid-wrap";
import type { HybridWrap, SignalMode } from "./contracts";
import { HYBRID_WRAP_MARKER } from "./limits";

export function hybridWrapMarker(): Uint8Array {
  return utf8(HYBRID_WRAP_MARKER);
}

export function isHybridWrapMarker(bytes: Uint8Array | undefined): boolean {
  if (!bytes || bytes.length !== HYBRID_WRAP_MARKER.length) return false;
  return fromUtf8(bytes) === HYBRID_WRAP_MARKER;
}

export interface HybridOpticalMeta {
  wrap: HybridWrap;
  sender: PublicDevice;
}

/** Prefixes a sealed Envelope with hybrid wrap metadata so Facet/acoustic descriptors stay small. */
export function packHybridOpticalPayload(envelope: Uint8Array, meta: HybridOpticalMeta): Uint8Array {
  const json = utf8(JSON.stringify({ wrap: meta.wrap, sender: meta.sender }));
  const header = new Uint8Array(8);
  header.set(utf8("HYB2"), 0);
  header[4] = (json.length >>> 24) & 0xff;
  header[5] = (json.length >>> 16) & 0xff;
  header[6] = (json.length >>> 8) & 0xff;
  header[7] = json.length & 0xff;
  return concat(header, json, envelope);
}

export function unpackHybridOpticalPayload(bytes: Uint8Array): { envelope: Uint8Array; meta: HybridOpticalMeta } {
  if (bytes.length < 8 || fromUtf8(bytes.subarray(0, 4)) !== "HYB2") throw new Error("not a hybrid optical payload");
  const metaLen = (bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!;
  if (metaLen < 2 || 8 + metaLen >= bytes.length) throw new Error("hybrid optical metadata truncated");
  const parsed = JSON.parse(fromUtf8(bytes.subarray(8, 8 + metaLen))) as HybridOpticalMeta;
  if (!parsed?.wrap || !parsed.sender) throw new Error("hybrid optical metadata missing");
  return { envelope: bytes.subarray(8 + metaLen), meta: parsed };
}

export function hybridDeviceOfferFrames(device: PublicDevice, transport: "qr" | "facet-t0" | "acoustic-a0" = "qr"): HybridOfferFrame[] {
  return fragmentHybridMetadata(utf8(JSON.stringify(device)), chunkSizeForTransport(transport));
}

export function reassembleHybridDeviceOffer(frames: readonly HybridOfferFrame[]): PublicDevice {
  return JSON.parse(fromUtf8(reassembleHybridMetadata(frames))) as PublicDevice;
}

/** Collects cycling `/h#` frames until the hybrid public device can be reassembled. */
export function mergeHybridOfferFrames(
  frames: readonly HybridOfferFrame[],
  next: HybridOfferFrame,
): { frames: HybridOfferFrame[]; device: PublicDevice | null } {
  const kept = frames.filter((f) => f.stream === next.stream && f.index !== next.index);
  const merged = [...kept, next];
  if (merged.length < next.total) return { frames: merged, device: null };
  try {
    return { frames: merged, device: reassembleHybridDeviceOffer(merged) };
  } catch {
    return { frames: merged, device: null };
  }
}

export function hybridOfferCode(origin: string, frame: HybridOfferFrame): string {
  return `${origin.replace(/\/+$/, "")}/h#${encode(utf8(JSON.stringify(frame)))}`;
}

export function parseHybridOfferCode(text: string): HybridOfferFrame {
  const url = new URL(text.trim());
  if (url.pathname.replace(/\/+$/, "") !== "/h") throw new Error("not a hybrid offer");
  const frag = url.hash.replace(/^#/, "");
  if (!frag) throw new Error("hybrid offer is missing its fragment");
  return JSON.parse(fromUtf8(decode(frag))) as HybridOfferFrame;
}

export function hybridWrapBytes(wrap: HybridWrap): Uint8Array {
  return encodeHybridWrap(wrap);
}

export function hybridWrapFromBytes(bytes: Uint8Array): HybridWrap {
  return decodeHybridWrap(bytes);
}

export function requireHybridRecipient(device: PublicDevice | null | undefined): PublicDevice {
  if (!device) throw new Error("incompatible-recipient");
  return device;
}

export function privateModeFor(mode: "direct" | "room" | "paired" | "airgap" | "sound"): SignalMode {
  return mode;
}

export type HybridOpenContext = {
  recipient: Device;
  sender?: PublicDevice;
};
