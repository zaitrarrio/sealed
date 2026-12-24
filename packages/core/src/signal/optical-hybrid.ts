/**
 * Offline hybrid framing for light and sound. Optical Lab measurements inform the
 * Fast acquisition budget; the Lab wire format is not a Facet identity proof.
 */
import { concat, utf8 } from "../bytes";
import { sha256 } from "../crypto/primitives";
import { encode, decode } from "../enterprise/crypto";
import {
  ACOUSTIC_A0_PAYLOAD_BYTES,
  ASSISTED_CONTROL_MAX_BYTES,
  FAST_MIN_CAMERA_FPS,
  FAST_MIN_PROJECTED_PX,
  FAST_PIXELS_PER_MODULE,
  FAST_ZOOM_COVERAGE,
  HYBRID_DEVICE_PUBLIC_BYTES,
  HYBRID_WRAP_JSON_BYTES,
  QR_VERSION40_BINARY_BYTES,
  T0_QR_SYMBOL_BYTES,
} from "./limits";

export interface HybridOfferFrame {
  version: 1;
  stream: string;
  index: number;
  total: number;
  digest: string;
  payload: string;
}

export function projectedSide(homography: readonly number[] | null): number {
  if (!homography || homography.length < 8) return 0;
  const H = homography;
  const points = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => {
    const z = H[6]! * x! + H[7]! * y! + 1;
    return [(H[0]! * x! + H[1]! * y! + H[2]!) / z, (H[3]! * x! + H[4]! * y! + H[5]!) / z];
  });
  const side = Math.min(
    ...points.map(([x, y], i) => {
      const [u, v] = points[(i + 1) % 4]!;
      return Math.hypot(x! - u!, y! - v!);
    }),
  );
  return Number.isFinite(side) ? Math.min(65535, Math.round(side)) : 0;
}

export function fastProfileEligible(opts: { projectedPx: number; cameraFps: number; grid?: number; bits?: number }): boolean {
  if (opts.projectedPx < FAST_MIN_PROJECTED_PX || opts.cameraFps < FAST_MIN_CAMERA_FPS) return false;
  if (opts.grid && opts.bits !== undefined) {
    const modules = [0, 32, 24, 20][opts.bits] ?? 32;
    return opts.projectedPx * 0.84 >= FAST_PIXELS_PER_MODULE * modules * opts.grid;
  }
  return true;
}

export function cameraReadbackPlan(opts: {
  projectedPx: number;
  targetZoom: number;
  maxZoom: number;
}): { zoom: number; coverage: number; rollbackExposure: boolean } {
  const coverage = FAST_ZOOM_COVERAGE;
  const zoom = Math.min(opts.maxZoom, Math.max(1, opts.targetZoom));
  return { zoom, coverage, rollbackExposure: opts.projectedPx < FAST_MIN_PROJECTED_PX };
}

export function chunkSizeForTransport(kind: "qr" | "facet-t0" | "acoustic-a0"): number {
  if (kind === "qr") return Math.min(QR_VERSION40_BINARY_BYTES, 1200);
  if (kind === "facet-t0") return T0_QR_SYMBOL_BYTES - 64;
  return ACOUSTIC_A0_PAYLOAD_BYTES - 16;
}

export function fragmentHybridMetadata(bytes: Uint8Array, chunkSize: number, stream = encode(sha256(bytes).subarray(0, 8))): HybridOfferFrame[] {
  if (chunkSize < 8) throw new Error("chunk too small");
  const digest = encode(sha256(bytes));
  const total = Math.max(1, Math.ceil(bytes.length / chunkSize));
  const frames: HybridOfferFrame[] = [];
  for (let i = 0; i < total; i++) {
    frames.push({
      version: 1,
      stream,
      index: i,
      total,
      digest,
      payload: encode(bytes.subarray(i * chunkSize, Math.min(bytes.length, (i + 1) * chunkSize))),
    });
  }
  return frames;
}

export function reassembleHybridMetadata(frames: readonly HybridOfferFrame[]): Uint8Array {
  if (frames.length === 0) throw new Error("no hybrid frames");
  const first = frames[0]!;
  const byIndex = new Map(frames.map((f) => [f.index, f]));
  if (byIndex.size !== first.total || first.total < 1) throw new Error("incomplete hybrid offer");
  const parts: Uint8Array[] = [];
  for (let i = 0; i < first.total; i++) {
    const frame = byIndex.get(i);
    if (!frame || frame.stream !== first.stream || frame.total !== first.total || frame.digest !== first.digest) {
      throw new Error("hybrid offer mismatch");
    }
    parts.push(decode(frame.payload));
  }
  const bytes = concat(...parts);
  if (encode(sha256(bytes)) !== first.digest) throw new Error("hybrid offer digest");
  return bytes;
}

export function hybridOfferFitsSingleQr(bytes: number): boolean {
  return bytes <= QR_VERSION40_BINARY_BYTES && bytes + HYBRID_DEVICE_PUBLIC_BYTES <= QR_VERSION40_BINARY_BYTES;
}

export function hybridWrapNeedsMultiFrame(wrapBytes: number): boolean {
  return wrapBytes > T0_QR_SYMBOL_BYTES || wrapBytes > ACOUSTIC_A0_PAYLOAD_BYTES;
}

export type AssistedMessage =
  | { kind: "pace"; missing: number[]; window: number }
  | { kind: "retry"; index: number }
  | { kind: "complete"; digest: string };

export function encodeAssistedControl(message: AssistedMessage, assisted: boolean, airgap: boolean): Uint8Array {
  if (!assisted) throw new Error("assisted transfer is opt-in");
  if (airgap) throw new Error("Air-gap cannot use network feedback");
  const bytes = utf8(JSON.stringify(message));
  if (bytes.length > ASSISTED_CONTROL_MAX_BYTES) throw new Error("assisted control too large");
  return bytes;
}

export function airgapNetworkAllowed(mode: "airgap" | "assisted"): boolean {
  return mode === "assisted";
}

export { HYBRID_WRAP_JSON_BYTES };
