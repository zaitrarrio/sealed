/**
 * Public contract of the Facet optical codec (spec §7, ADR-0008–0010). UI layers (web canvas, React Native)
 * depend only on these types; the implementation lives alongside in this folder.
 */

import type { TrackSource } from "./tracking";

export type Tier = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** Negotiated inner-FEC level (codec v4): parity 32/48/64 bytes per RS(255,k) codeword. FEC-1 is the historical default. */
export type FecLevel = 0 | 1 | 2;

/** An RGBA image, 4 bytes per pixel, row-major, as produced by canvas getImageData or a camera frame. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** A luma-only image (Y plane) for decoders that do not need color, e.g. T0 QR or header strips. */
export interface LumaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export type FrameType = "calibration" | "descriptor" | "data" | "end";

/** One frame ready to show; `pixels` is rendered at the requested size by `renderFrame`. */
export interface FacetFrame {
  tier: Tier;
  type: FrameType;
  /** Number of display refreshes (at 60 Hz) to hold this frame; double on 120 Hz displays. */
  holdRefreshes: number;
  sequence: number;
}

/** Common interface for optical frame senders (FacetSender, PatchSender). */
export interface FrameSender {
  readonly tier: Tier;
  readonly finished: boolean;
  next(): FacetFrame;
  /**
   * Two frames of the same stream in one tick (Phase 2 dual-code), when the sender supports it. Each call
   * advances the symbol schedule, so data frames carry disjoint symbols; calibration/descriptor frames are
   * identical in both copies. Absent for senders that only emit one code per tick.
   */
  nextDual?: () => [FacetFrame, FacetFrame];
  render(frame: FacetFrame, sizePx: number): RgbaImage;
  qrModules(frame: FacetFrame): { size: number; modules: Uint8Array } | null;
  qrText(frame: FacetFrame): string | null;
}

/** Decoded stream descriptor (spec §7.5): everything a receiver needs besides the data frames. */
export interface StreamDescriptor {
  streamId: Uint8Array; // 4 bytes
  tier: Tier;
  /** Inner-FEC level of a codec-v4 grid stream (absent = FEC-1, the historical parity-48 default). */
  fecLevel?: FecLevel;
  /** RaptorQ object transmission information, encoded (12 bytes). */
  oti: Uint8Array;
  /** Air-gap secure: sender agreement public key and HPKE wrap of the CEK to the receiver. */
  senderPublicKey?: Uint8Array;
  wrap?: Uint8Array;
  /** Broadcast (open): the CEK in clear. */
  cek?: Uint8Array;
  /** Publisher identity for signed broadcasts. */
  publisherFingerprint?: Uint8Array;
  publisherSigningKey?: Uint8Array;
  /** Signature (type "broadcast") over {stream_id, oti, manifest digest}. */
  signature?: Uint8Array;
  /** SHA-256 of the Envelope's manifest part, bound by the signature. */
  manifestDigest?: Uint8Array;
  /**
   * The Envelope's manifest part (header ∥ sealed manifest), when it fits in a descriptor frame, so a receiver
   * can show file names before the data completes (spec §6.5 step 4).
   */
  manifestPart?: Uint8Array;
  /** Sender's display label (Air-gap without a device identity; otherwise the signed manifest carries it). */
  senderLabel?: string;
}

export interface ReceiveProgress {
  streamId: Uint8Array | null;
  tier: Tier | null;
  framesSeen: number;
  framesDecoded: number;
  symbolsReceived: number;
  symbolsNeeded: number;
  blocksComplete: number;
  blockCount: number;
  /** 0–1 estimate of completion. */
  fraction: number;
  /** Bytes per symbol of the stream being decoded, once its descriptor is known. */
  symbolSize: number | null;
  /** Fraction of recent data frames missed, from gaps in the ESI sequence; null until enough frames (ADR-0022). */
  recentLoss: number | null;
  calibrated: boolean;
  complete: boolean;
  glareErasures?: number;
}

export interface CapabilityMeasurement {
  captureFps: number;
  /** Code width in sensor pixels divided by grid cells, measured from detected anchors. */
  pixelsPerCell: number;
  /**
   * Pixels per cell of each code decoded in the last push (Phase 2 dual-code): one entry per set that decoded.
   * Empty when the last push decoded nothing. `pixelsPerCell` above is the best (largest) entry, which is the
   * code the tier choice should be made against.
   */
  pixelsPerCellList?: number[];
  decodeMsPerFrame: number;
  /** Phase 0 receive-path instrumentation (sealed-tauri transmission port); see `ReceiveMetrics`. */
  metrics: ReceiveMetrics;
}

/**
 * Wall time per receive stage of the last processed frame, in milliseconds. A bucket is null when the stage
 * did not run in that frame, or cannot be timed on that path — never a guessed number.
 */
export interface ReceiveStageTimes {
  /** Anchor detection (detector scan + homography fit/refine). */
  detectMs: number | null;
  /** Cell sampling + colour classification (plus the calibration fit on calibration frames). */
  sampleMs: number | null;
  /** Header + data Reed–Solomon decode. */
  rsDecodeMs: number | null;
  /** RaptorQ symbol ingest / block completion. */
  raptorQMs: number | null;
}

/**
 * Phase 0 receive-path instrumentation (sealed-tauri transmission port): what the last processed frame
 * measured, so later phases compare decoders instead of guessing. A field is null when the metric is not
 * measurable in the path that produced the frame. `pixelsPerCell` and `captureFps` live on
 * `CapabilityMeasurement` itself.
 */
export interface ReceiveMetrics {
  /**
   * What the receiver is tracking (Phase 4 `TrackSource`): 0 = sealed anchor lock, 1 = AprilTag full-frame
   * lock, 2 = AprilTag ROI lock, 5 = predicted holdover (no lock this frame). Null when the last frame
   * achieved no lock. 3/4 are tauri-only (finder track / finder full search).
   */
  trackSource: TrackSource | null;
  /**
   * RMS reprojection error (px) of the detected anchor centers through the fitted homography — the four
   * corners plus every attached mid-edge anchor on v2 frames. Null when no homography was fitted on the last
   * frame. (With four points the fit is exact through the refined anchors, so a v1 frame reads the sub-cell
   * anchor-refinement displacement, not zero.)
   */
  cornerErrorPx: number | null;
  /**
   * Candidate frames in the last push whose header/payload CRC failed after RS decode; null when no candidate
   * was examined. Header strips that fail RS decode never become candidates and are not counted.
   */
  crcFailedTiles: number | null;
  /** Cells suspected of glare in the last frame. Null: the grid path has no saturation detector yet. */
  glareSuspectTiles: number | null;
  /** Wall time per receive stage for the last processed frame; null before any frame is pushed. */
  stageTimes: ReceiveStageTimes | null;
  /** Consecutive image frames with zero usable grid cells (no observation sampled). Code and frame-bytes pushes leave it unchanged. */
  zeroTileStreak: number;
}
