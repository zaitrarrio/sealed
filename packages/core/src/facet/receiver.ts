/**
 * FacetReceiver: consumes camera frames, decodes T0 (QR) and T1–T3 (grid) frames, and reconstructs the Envelope
 * with RaptorQ (spec §7.6).
 *
 * Stream handling: the receiver locks onto `expectedStreamId` or, failing that, the first stream_id of a frame
 * whose header CRC verifies against its payload. One stream may carry several tier sub-streams (Broadcast
 * interleave): each has its own descriptor and RaptorQ decoder, and the first to complete wins. Data symbols that
 * arrive before their tier's descriptor are buffered (bounded) and replayed once the OTI is known.
 *
 * Calibration is tracked per tier. Until a calibration frame has been seen, frames are decoded with a per-frame
 * fallback calibration from the anchors (sRGB tone curve, diagonal gain/offset).
 */
import { RaptorQDecoder, decodeOti } from "../fec/index";
import { ctEqual } from "../bytes";
import type { CapabilityMeasurement, FecLevel, ReceiveMetrics, ReceiveProgress, ReceiveStageTimes, RgbaImage, StreamDescriptor, Tier } from "./types";
import { DEFAULT_FEC_LEVEL, gridVersionForSize, isFecLevel, isT0SymbolSize, symbolSizeFor, type GridTier } from "./tiers";
import { LossEstimator } from "./backchannel";
import { GridDetector, gridHomography, gridSizesFor, homographyCornerError, pixelsPerCell, type CornerSet, type LumaPlane } from "./detect";
import { anchorPoints, refineHomography } from "./refine";
import { gridLayout, gridTierForSize } from "./layout";
import { calibrationPicture } from "./grid";
import { anchorCalibration, defaultCalibration, fitChannel, DEFAULT_SIGMA, type ChannelCalibration } from "./calibrate";
import { decodeData, decodeHeaders, observe, type FusionStats, type HeaderCandidate } from "./decode";
import { decodeDescriptorPayload } from "./descriptor";
import { HEADER_BYTES, APRILTAG_CODEC_VERSION, QUAD_FEC_CODEC_VERSION, headerCrcMatches, parseFrameHeader, type FrameHeader } from "./header";
import { qrFrameBytes, readQr } from "./qr";
import { paletteExcess } from "./palette";
import { LdaDemod, type DemodKind, type LdaMode } from "./demod-lda";
import { cornerSetsFromTags, detectTags, detectTagsSeeded, detectTagsUpscaled, type TagDetection } from "./apriltag";
import { TrackingState, TrackSource, ZERO_TILE_LIMIT } from "./tracking";
import type { Homography } from "./homography";

export interface FacetReceiverOptions {
  expectedStreamId?: Uint8Array;
  /** Tiers this receiver decodes (default all). A T0-only receiver models a plain QR scanner. */
  tiers?: readonly Tier[];
  /**
   * Whether `push(image)` decodes grid tiers from pixels (default true). False when a native decoder handles
   * grid frames and feeds them through `pushFrameBytes`, so images are only searched for QR codes.
   */
  gridFromImages?: boolean;
  /**
   * Cell classifier for grid tiers (Phase 1b): `sealed` (default) is the VAMP-only path; `lda` classifies
   * colour with the ported tauri LDA demodulator and feeds it into VAMP (see `ldaMode`). The LDA state is
   * per tier and learns decision-directed from RS-passing codewords.
   */
  demod?: DemodKind;
  /** How LDA feeds VAMP: `priors` (default, colour log-priors) or `features` (LDA-corrected residuals). */
  ldaMode?: LdaMode;
  /**
   * AprilTag tracking experiment (Phase 4, default false): when on, grid frames are acquired from
   * tag36h11 corner tags (codec v3) with pose prediction, ROI re-detection and holdover; the sealed
   * anchor detector stays the fallback. When off, the receiver is bit-identical to the pre-Phase-4 path
   * (no tag detection runs at all) and v3 frames are rejected cleanly via the version nibble.
   */
  apriltag?: boolean;
  /**
   * Negotiated inner-FEC level this receiver decodes codec-v4 streams at (default FEC-1).
   * Palette tiers 6–8 and FEC-0/2 streams must match it; a mismatched v4 stream fails its
   * header CRC / descriptor size check and is rejected cleanly. v1–v3 streams are unaffected.
   */
  fecLevel?: FecLevel;
}

interface TierState {
  descriptor: StreamDescriptor | null;
  decoder: RaptorQDecoder | null;
  /** Symbol size of this stream (from its descriptor's OTI). */
  symbolSize: number | null;
  pending: { sbn: number; esi: number; symbol: Uint8Array }[];
  seen: Set<string>;
}

interface Calib {
  channel: ChannelCalibration;
  centroids: Float32Array;
}

const MAX_PENDING = 512;
const MAX_FUSION = 48;
const MAX_CAL_RMS = 0.12;
/** Registration fits worse than this (relative luma RMS) are discarded in favor of the detector's estimate. */
const MAX_REFINE_RMS = 0.45;

function now(): number {
  const p = (globalThis as { performance?: { now(): number } }).performance;
  return p ? p.now() : Date.now();
}

function emptyProgress(): ReceiveProgress {
  return {
    streamId: null,
    tier: null,
    framesSeen: 0,
    framesDecoded: 0,
    symbolsReceived: 0,
    symbolsNeeded: 0,
    blocksComplete: 0,
    blockCount: 0,
    fraction: 0,
    symbolSize: null,
    recentLoss: null,
    calibrated: false,
    complete: false,
  };
}

function emptyMetrics(): ReceiveMetrics {
  return {
    trackSource: null,
    cornerErrorPx: null,
    crcFailedTiles: null,
    glareSuspectTiles: null,
    stageTimes: null,
    zeroTileStreak: 0,
  };
}

/** Per-push instrumentation accumulator (Phase 0); reset by `beginFrame`, frozen by `finishFrame`. */
interface FrameAcc {
  trackSource: TrackSource | null;
  cornerErrorPx: number | null;
  crcFailedTiles: number | null;
  stageTimes: ReceiveStageTimes;
  /** True once an observation was sampled (grid cells usable) in this push. */
  observed: boolean;
  /** True once the grid path ran in this push. */
  gridRan: boolean;
}

function freshAcc(): FrameAcc {
  return {
    trackSource: null,
    cornerErrorPx: null,
    crcFailedTiles: null,
    stageTimes: { detectMs: null, sampleMs: null, rsDecodeMs: null, raptorQMs: null },
    observed: false,
    gridRan: false,
  };
}

export class FacetReceiver {
  private streamId: Uint8Array | null;
  private readonly allowed: Set<Tier>;
  private readonly detector = new GridDetector();
  private readonly tiers = new Map<Tier, TierState>();
  private readonly calibration = new Map<GridTier, Calib>();
  private readonly fusion = new Map<string, FusionStats>();
  private completedTier: Tier | null = null;
  private resultBytes: Uint8Array | null = null;
  private framesSeen = 0;
  private framesDecoded = 0;
  private timestamps: number[] = [];
  private decodeMs: number[] = [];
  private lastPixelsPerCell = NaN;
  /** Pixels per cell of each code decoded in the last push (Phase 2 dual-code); reset by `beginFrame`. */
  private lastPixelsPerCellList: number[] = [];
  private lastTier: Tier | null = null;
  private gridFromImages: boolean;
  private demodKind: DemodKind;
  private ldaMode: LdaMode;
  /** Per-tier LDA state (created lazily; survives across frames so learning accumulates). */
  private readonly lda = new Map<GridTier, LdaDemod>();
  /** AprilTag experiment flag (Phase 4); see `FacetReceiverOptions.apriltag`. */
  private apriltagEnabled: boolean;
  private fecLevelValue: FecLevel;
  /** Tag-tracker state (pose predictor, settle, holdover); only used when the experiment is on. */
  private readonly tracking = new TrackingState();
  private _progress: ReceiveProgress = emptyProgress();
  private readonly lossEstimator = new LossEstimator();
  /** Instrumentation of the last processed frame (Phase 0); see `ReceiveMetrics`. */
  private lastMetrics: ReceiveMetrics = emptyMetrics();
  private zeroTileStreak = 0;
  private acc: FrameAcc = freshAcc();

  constructor(opts: FacetReceiverOptions = {}) {
    if (opts.expectedStreamId && opts.expectedStreamId.length !== 4) throw new RangeError("expectedStreamId must be 4 bytes");
    this.streamId = opts.expectedStreamId ? opts.expectedStreamId.slice() : null;
    this.allowed = new Set(opts.tiers ?? [0, 1, 2, 3, 6, 7, 8]);
    this.gridFromImages = opts.gridFromImages ?? true;
    this.demodKind = opts.demod ?? "sealed";
    this.ldaMode = opts.ldaMode ?? "priors";
    this.apriltagEnabled = opts.apriltag ?? false;
    this.fecLevelValue = isFecLevel(opts.fecLevel) ? opts.fecLevel : DEFAULT_FEC_LEVEL;
  }

  /** Negotiated FEC level for codec-v4 streams; takes effect on the next frame. */
  setFecLevel(level: FecLevel): void {
    if (isFecLevel(level)) this.fecLevelValue = level;
  }
  get fecLevel(): FecLevel {
    return this.fecLevelValue;
  }

  /** See `FacetReceiverOptions.gridFromImages`; may be changed once a native decoder has loaded. */
  setGridFromImages(enabled: boolean): void {
    this.gridFromImages = enabled;
  }

  /** Cell classifier in use (Phase 1b); takes effect on the next frame. */
  setDemod(kind: DemodKind, mode?: LdaMode): void {
    this.demodKind = kind;
    if (mode) this.ldaMode = mode;
  }

  /** AprilTag tracking experiment (Phase 4); takes effect on the next frame. */
  setApriltag(enabled: boolean): void {
    this.apriltagEnabled = enabled;
    if (!enabled) this.tracking.reset();
  }

  get apriltag(): boolean {
    return this.apriltagEnabled;
  }

  get demod(): DemodKind {
    return this.demodKind;
  }

  /** LDA state for a tier (undefined until the tier first decodes with `demod: "lda"`). */
  ldaState(tier: GridTier): LdaDemod | undefined {
    return this.lda.get(tier);
  }

  private ldaFor(tier: GridTier): LdaDemod {
    let s = this.lda.get(tier);
    if (!s) {
      s = new LdaDemod();
      this.lda.set(tier, s);
    }
    return s;
  }

  get progress(): ReceiveProgress {
    return this._progress;
  }

  /** Descriptor of the completed tier stream, else the most advanced one seen so far. */
  get descriptor(): StreamDescriptor | null {
    if (this.completedTier !== null) return this.tiers.get(this.completedTier)?.descriptor ?? null;
    let best: StreamDescriptor | null = null;
    let bestFraction = -1;
    for (const [, st] of this.tiers) {
      if (!st.descriptor) continue;
      const f = st.decoder ? fractionOf(st.decoder) : 0;
      if (f > bestFraction) {
        bestFraction = f;
        best = st.descriptor;
      }
    }
    return best;
  }

  /** Descriptor of a specific tier sub-stream, if seen. */
  descriptorFor(tier: Tier): StreamDescriptor | null {
    return this.tiers.get(tier)?.descriptor ?? null;
  }

  result(): Uint8Array | null {
    return this.resultBytes ? this.resultBytes.slice() : null;
  }

  measure(): CapabilityMeasurement {
    let fps = 0;
    if (this.timestamps.length >= 2) {
      const d: number[] = [];
      for (let i = 1; i < this.timestamps.length; i++) {
        const dt = (this.timestamps[i] as number) - (this.timestamps[i - 1] as number);
        if (dt > 0) d.push(dt);
      }
      if (d.length) {
        d.sort((a, b) => a - b);
        fps = 1000 / (d[d.length >> 1] as number);
      }
    }
    const ms = this.decodeMs.length ? this.decodeMs.reduce((a, b) => a + b, 0) / this.decodeMs.length : NaN;
    // Phase 2 dual-code: decodeMsPerFrame already covers the whole push (push() times tryGrid end to end), so
    // a two-code push correctly reads as roughly twice a single-code push against the tier budgets. The best
    // (largest) pixels-per-cell is the code the tier choice is made against.
    const ppcList = [...this.lastPixelsPerCellList];
    return {
      captureFps: fps,
      pixelsPerCell: ppcList.length ? Math.max(...ppcList) : this.lastPixelsPerCell,
      pixelsPerCellList: ppcList,
      decodeMsPerFrame: ms,
      metrics: this.lastMetrics,
    };
  }

  /** Resets the per-push instrumentation accumulator. */
  private beginFrame(): void {
    this.acc = freshAcc();
    this.lastPixelsPerCellList = [];
  }

  /** Adds `ms` to one stage bucket of the current push (a bucket stays null until its stage runs). */
  private addStage(bucket: keyof ReceiveStageTimes, ms: number): void {
    const st = this.acc.stageTimes;
    st[bucket] = (st[bucket] ?? 0) + ms;
  }

  /** Records that a candidate frame was examined for CRC in this push (baseline 0 before any failure). */
  private noteCandidate(): void {
    if (this.acc.crcFailedTiles === null) this.acc.crcFailedTiles = 0;
  }

  /** Freezes the current push's instrumentation into `lastMetrics`. */
  private finishFrame(): void {
    const acc = this.acc;
    if (acc.gridRan) {
      this.zeroTileStreak = acc.observed ? 0 : this.zeroTileStreak + 1;
      // Phase 4 zero-tile watchdog: three consecutive zero-tile frames drop the tracked AprilTag pose
      // so the next frame re-acquires from scratch instead of chasing a stale prediction.
      if (this.apriltagEnabled && this.zeroTileStreak >= ZERO_TILE_LIMIT) this.tracking.reset();
    }
    this.lastMetrics = {
      trackSource: acc.trackSource,
      cornerErrorPx: acc.cornerErrorPx,
      crcFailedTiles: acc.crcFailedTiles,
      glareSuspectTiles: null,
      stageTimes: acc.stageTimes,
      zeroTileStreak: this.zeroTileStreak,
    };
  }

  push(image: RgbaImage, timestampMs?: number): ReceiveProgress {
    this.framesSeen++;
    if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
      this.timestamps.push(timestampMs);
      if (this.timestamps.length > 120) this.timestamps.shift();
    }
    if (this.resultBytes) return this.updateProgress();
    this.beginFrame();
    try {
      if (isImage(image)) {
        let handled = false;
        if (this.gridFromImages && [1, 2, 3, 6, 7, 8].some((t) => this.allowed.has(t as Tier))) {
          const t0 = now();
          handled = this.tryGrid(image);
          if (handled) {
            this.decodeMs.push(now() - t0);
            if (this.decodeMs.length > 120) this.decodeMs.shift();
          }
        }
        if (!handled && this.allowed.has(0)) this.tryQr(image);
      }
    } catch {
      // Malformed or adversarial frames must never break the capture loop.
    }
    this.finishFrame();
    return this.updateProgress();
  }

  /**
   * Feeds one QR code read by an external detector (a phone's system QR scanner, the web BarcodeDetector): its
   * text, or its bytes when the detector exposes them. Use this instead of `push` when the platform finds codes
   * itself — it is far faster than decoding camera frames here and needs no alignment. Non-Sealed codes and
   * codes from other streams are ignored. Never throws.
   */
  pushQrCode(content: string | Uint8Array, timestampMs?: number): ReceiveProgress {
    this.framesSeen++;
    if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
      this.timestamps.push(timestampMs);
      if (this.timestamps.length > 120) this.timestamps.shift();
    }
    if (this.resultBytes || !this.allowed.has(0)) return this.updateProgress();
    this.beginFrame();
    try {
      const bytes = qrFrameBytes(content);
      if (bytes) this.acceptT0(bytes);
    } catch {
      // Malformed or adversarial codes must never break the capture loop.
    }
    this.finishFrame();
    return this.updateProgress();
  }

  /**
   * Feeds one frame decoded outside this receiver as header ∥ payload bytes: a grid frame from the native
   * decoder (ADR-0023), or a T0 frame from a detector that exposes bytes. The header's tier must be one this
   * receiver allows and the payload must be that tier's symbol size (any T0 profile size for tier 0); the header
   * CRC binds the two. Calibration frames (empty payload) are counted but carry no symbol. Never throws.
   */
  pushFrameBytes(bytes: Uint8Array, timestampMs?: number): ReceiveProgress {
    this.framesSeen++;
    if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
      this.timestamps.push(timestampMs);
      if (this.timestamps.length > 120) this.timestamps.shift();
    }
    if (this.resultBytes) return this.updateProgress();
    this.beginFrame();
    try {
      if (bytes.length >= HEADER_BYTES) {
        const header = bytes.subarray(0, HEADER_BYTES);
        const payload = bytes.subarray(HEADER_BYTES);
        const h = parseFrameHeader(header);
        // A v3 frame is only accepted when the AprilTag experiment is on; a v1/v2 receiver rejects it
        // cleanly via the version nibble (no CRC count, no state change, never silently misdecoded).
        if (h && this.allowed.has(h.tier) && (h.version !== APRILTAG_CODEC_VERSION || this.apriltagEnabled)) {
          this.noteCandidate();
          if (!headerCrcMatches(header, payload)) {
            this.acc.crcFailedTiles = (this.acc.crcFailedTiles ?? 0) + 1;
          } else {
            const sizeOk = h.tier === 0 ? isT0SymbolSize(payload.length) : payload.length === symbolSizeFor(h.tier, h.version === QUAD_FEC_CODEC_VERSION ? this.fecLevelValue : DEFAULT_FEC_LEVEL) || (h.type === "calibration" && payload.length === 0);
            if (sizeOk) {
              this.lastTier = h.tier;
              if (h.type === "calibration") {
                if (this.streamMatches(h)) {
                  this.lockStream(h.streamId);
                  this.framesDecoded++;
                }
              } else this.accept(h, payload);
            }
          }
        }
      }
    } catch {
      // Malformed or adversarial frames must never break the capture loop.
    }
    this.finishFrame();
    return this.updateProgress();
  }

  // ---------------------------------------------------------------- T0

  private tryQr(image: RgbaImage): boolean {
    const bytes = readQr(image);
    return bytes ? this.acceptT0(bytes) : false;
  }

  private acceptT0(bytes: Uint8Array): boolean {
    if (bytes.length < HEADER_BYTES + 2) return false;
    const header = bytes.subarray(0, HEADER_BYTES);
    const payload = bytes.subarray(HEADER_BYTES);
    const h = parseFrameHeader(header);
    if (!h || h.tier !== 0 || !isT0SymbolSize(payload.length)) return false;
    this.noteCandidate();
    if (!headerCrcMatches(header, payload)) {
      this.acc.crcFailedTiles = (this.acc.crcFailedTiles ?? 0) + 1;
      return false;
    }
    return this.accept(h, payload);
  }

  // ---------------------------------------------------------------- grid

  /**
   * Grid decode for one camera frame. Phase 4: with the experiment on, AprilTag locks are tried first and
   * the sealed finder sets run only when no tag lock decodes; with it off, this is exactly the pre-Phase-4
   * path (finder sets only). Returns true when at least one frame was accepted from this push.
   */
  private tryGrid(image: RgbaImage): boolean {
    this.acc.gridRan = true;
    const tDetect = now();
    const sets = this.detector.detect(image);
    this.addStage("detectMs", now() - tDetect);
    const luma = this.detector.luma;
    if (!luma) return false;
    let decoded = 0;
    // Phase 4: tag locks first (experiment only); the sealed finder sets are the fallback when no tag
    // lock decodes. With the experiment off this is exactly the pre-Phase-4 path.
    if (this.apriltagEnabled) decoded += this.tryTags(image, luma, sets);
    if (decoded === 0) decoded += this.tryFinderSets(image, luma, sets);
    if (this.apriltagEnabled && decoded === 0 && this.tracking.holdoverActive()) {
      // No lock from either path: report the motion-model prediction (it decodes nothing).
      this.acc.trackSource = TrackSource.Predicted;
    }
    return decoded > 0;
  }

  /**
   * Phase 4 AprilTag acquisition (experiment only). Seeded first: each finder corner set's homography
   * samples the four tag zones (`detectTagsSeeded`) — sealed's near-black field percolates the strict-dark
   * mask, so blind contour detection cannot isolate tags on a rendered grid (see `apriltag.ts`), and the
   * finder is what proposes the geometry. The tag IDs canonicalize the set's rotation (v3 finder sets
   * arrive in all four rotations) and identify the code, so two codes side by side lock as two poses.
   * Blind contour detection (`detectTags`, then 2x upscaled when tags were seen but no code reached two)
   * runs only when the finder found no set at all to seed from. A tag set counts as a lock only when
   * `decodeGrid` accepts at least one frame from it — header RS + CRC and at least one codeword RS
   * decode — so a biased tag quad can only miss, never lock. Returns frames accepted.
   */
  private tryTags(image: RgbaImage, luma: LumaPlane, finderSets: readonly CornerSet[]): number {
    let tags: TagDetection[] = [];
    let roiUsed = false;
    // Seeded acquisition over the finder sets (rotations of one geometry deduped; tags union across sets
    // so two codes side by side both lock).
    const seenSets = new Set<string>();
    for (const fset of finderSets) {
      const key = fset.points
        .map((p) => `${Math.round(p[0])},${Math.round(p[1])}`)
        .sort()
        .join("|");
      if (seenSets.has(key)) continue;
      seenSets.add(key);
      for (const n of gridSizesFor(fset)) {
        const h0 = gridHomography(fset, n, luma, APRILTAG_CODEC_VERSION);
        if (!h0) continue;
        const found = detectTagsSeeded(luma, fset, n, h0);
        if (found.length > 0) {
          tags.push(...found);
          break;
        }
      }
    }
    if (tags.length === 0 && finderSets.length === 0) {
      // Blind contour fallback: ROI tags first, then the full frame, then 2x upscaled when tags were
      // seen but no code reached the 2-tag minimum.
      const t0 = now();
      const roi = this.tracking.predictedRoi(luma.width, luma.height);
      tags = roi ? detectTags(luma, roi) : [];
      roiUsed = roi !== null;
      if (tags.length === 0) {
        tags = detectTags(luma);
        roiUsed = false;
      }
      this.addStage("detectMs", now() - t0);
      if (tags.length >= 1 && cornerSetsFromTags(tags, this.detector.midClusters).length === 0) {
        const up = detectTagsUpscaled(luma, roiUsed ? roi : null);
        if (cornerSetsFromTags(up, this.detector.midClusters).length > 0) tags = up;
      }
    }
    const sets = cornerSetsFromTags(tags, this.detector.midClusters);
    if (sets.length === 0) {
      this.tracking.noteMiss();
      return 0;
    }
    let decoded = 0;
    for (const set of sets) {
      const tagCode = set.tagCode ?? 0;
      for (const n of gridSizesFor(set)) {
        const tiers = gridTierForSize(n).filter((t) => this.allowed.has(t));
        if (tiers.length === 0) continue;
        const t1 = now();
        const coarse = gridHomography(set, n, luma, APRILTAG_CODEC_VERSION);
        if (!coarse) continue;
        const h = this.refine(luma, coarse, tiers, APRILTAG_CODEC_VERSION, tagCode);
        this.addStage("detectMs", now() - t1);
        const count = this.decodeGrid(image, h, n, tiers, APRILTAG_CODEC_VERSION, tagCode);
        if (count > 0) {
          const ppc = pixelsPerCell(h, n);
          this.lastPixelsPerCell = Number.isNaN(this.lastPixelsPerCell) ? ppc : Math.max(this.lastPixelsPerCell, ppc);
          this.lastPixelsPerCellList.push(ppc);
          const errPx = homographyCornerError(set, n, h, APRILTAG_CODEC_VERSION);
          this.acc.trackSource = roiUsed ? TrackSource.ApriltagRoi : TrackSource.Apriltag;
          this.acc.cornerErrorPx = errPx;
          this.tracking.noteLock(
            set.points,
            roiUsed ? TrackSource.ApriltagRoi : TrackSource.Apriltag,
            errPx ?? 0,
            tags.filter((t) => t.code === tagCode).length,
            ppc,
            n,
          );
          decoded += count;
        }
      }
    }
    if (decoded === 0) this.tracking.noteMiss();
    return decoded;
  }

  /**
   * Decode each distinct code in the image. Several candidate sets can describe the same code:
   * three real corners and a spurious fourth can still read the intact header strip. After the
   * real set succeeds the alreadyHave shortcut would count that header again without reading data.
   * Only suppress alternatives after success so a failed fit cannot hide a valid one.
   *
   * Phantom cross-sets (corners borrowed from both codes) can pass the detector's geometry gates and outrank
   * a true set; they are rejected downstream by the header CRC and the loop continues to the next set — the
   * CRC-continue behaviour is what makes multi-code scanning safe. The detector already groups corner
   * clusters by fitted unit before combining them (selectCornerSets), which keeps most cross-code mixes out;
   * no extra proximity partitioning is applied here because the two true codes sit about one code-width apart
   * and a distance cut cannot separate a phantom centred between them from a true neighbour.
   */
  private tryFinderSets(image: RgbaImage, luma: LumaPlane, sets: ReturnType<GridDetector["detect"]>): number {
    let decoded = 0;
    const accepted: CornerSet[] = [];
    for (const set of sets) {
      if (reusesThreeCorners(set, accepted)) continue;
      for (const n of gridSizesFor(set)) {
        // The grid size identifies the codec version for v1 (112/144) and v2 (120/152); v3 shares the v2
        // sizes, so a v3 frame found here is rejected downstream by the header-nibble filter in
        // `decodeGrid` (nibble 3 != attempt version 2) and never misdecoded.
        const version = gridVersionForSize(n);
        if (!version) continue;
        const tiers = gridTierForSize(n).filter((t) => this.allowed.has(t));
        if (tiers.length === 0) continue;
        const t0 = now();
        const coarse = gridHomography(set, n, luma);
        if (!coarse) continue;
        const h = this.refine(luma, coarse, tiers, version);
        this.addStage("detectMs", now() - t0);
        this.acc.trackSource = 0;
        this.acc.cornerErrorPx = homographyCornerError(set, n, h);
        const count = this.decodeGrid(image, h, n, tiers, version);
        if (count > 0) {
          const ppc = pixelsPerCell(h, n);
          this.lastPixelsPerCell = Number.isNaN(this.lastPixelsPerCell) ? ppc : Math.max(this.lastPixelsPerCell, ppc);
          this.lastPixelsPerCellList.push(ppc);
          decoded += count;
          accepted.push(set);
          break;
        }
      }
    }
    return decoded;
  }

  /**
   * Sub-cell registration: aligns the anchors' known structure to the luma with the current blur estimate. The
   * detector's anchor centers are good to ≈ 0.1–0.2 cell; glyph quadrants need a few hundredths.
   */
  private refine(luma: LumaPlane, coarse: Homography, tiers: GridTier[], version: 1 | 2 | 3 | 4, tagCode: 0 | 1 = 0): Homography {
    const tier = tiers.find((t) => this.calibration.has(t)) ?? (tiers[0] as GridTier);
    const sigma = this.calibration.get(tier)?.channel.sigma ?? DEFAULT_SIGMA;
    const r = refineHomography(luma, coarse, anchorPoints(gridLayout(tier, version, tagCode, this.fecLevelValue), sigma));
    return r && r.rms < MAX_REFINE_RMS ? r.h : coarse;
  }

  private calibFor(tier: GridTier, image: RgbaImage, h: Homography, version: 1 | 2 | 3 | 4, tagCode: 0 | 1 = 0): Calib | null {
    const c = this.calibration.get(tier);
    if (c) return c;
    const layout = gridLayout(tier, version, tagCode, this.fecLevelValue);
    const fallback = anchorCalibration(image, h, layout, defaultCalibration());
    if (!fallback) return null;
    return { channel: fallback, centroids: paletteExcess(tier) };
  }

  /**
   * Decodes every header candidate of one corner set. Returns the number of frames accepted. Phase 2
   * dual-code decisions, documented because the old code stopped the scan here:
   * - calibration success CONTINUES: the second code's calibration frame is the same stream/tier, so it
   *   refits the same channel — harmless, and stopping would drop the second code's data candidates.
   * - already-have duplicates CONTINUE: the copy in hand may be a duplicate while the other code holds a new
   *   symbol of the same stream; stopping on a duplicate would lose it. (The duplicate itself is still
   *   counted as a decoded frame, as before.)
   * - CRC failure CONTINUES (unchanged): a phantom cross-set fails the header CRC and the next set is tried.
   */
  private decodeGrid(image: RgbaImage, h: Homography, n: number, tiers: GridTier[], version: 1 | 2 | 3 | 4, tagCode: 0 | 1 = 0): number {
    // Header strips are identical for all tiers of the same grid size; decode them with the first tier's layout.
    const probeTier = this.lastTier !== null && tiers.includes(this.lastTier as GridTier) ? (this.lastTier as GridTier) : (tiers[0] as GridTier);
    const probeCal = this.calibFor(probeTier, image, h, version, tagCode);
    if (!probeCal) return 0;
    const tSample = now();
    const probe = observe(image, h, gridLayout(probeTier, version, tagCode, this.fecLevelValue), probeCal.channel, probeCal.centroids);
    this.addStage("sampleMs", now() - tSample);
    if (!probe) return 0;
    this.acc.observed = true;
    const tRs = now();
    // The header's codec version nibble is the authority: a candidate counts only when the nibble and the
    // grid size agree on this attempt's version. A v3 header in a v2 attempt (finder set on a v3 frame) or
    // a v1 nibble in a 120/152 grid is a torn/misaligned read, not a frame.
    const candidates = decodeHeaders(probe).filter((c) => {
      const hv = c.header.version;
      // Finder attempt (version 2 geometry) also accepts v4 (same geometry, palette/FEC);
      // v3 only in the AprilTag attempt; v1 only at v1 sizes.
      const versionOk =
        version === APRILTAG_CODEC_VERSION ? hv === APRILTAG_CODEC_VERSION : hv === version || (version === 2 && hv === QUAD_FEC_CODEC_VERSION);
      return versionOk && gridVersionForSize(n, hv) === hv && tiers.includes(c.header.tier as GridTier) && this.streamMatches(c.header);
    });
    this.addStage("rsDecodeMs", now() - tRs);
    let accepted = 0;
    for (const cand of candidates) {
      const tier = cand.header.tier as GridTier;
      const layout = gridLayout(tier, cand.header.version as 1 | 2 | 3 | 4, tagCode, this.fecLevelValue);
      if (layout.n !== n) continue;
      if (cand.header.type === "calibration") {
        if (this.calibrate(image, h, tier, cand, cand.header.version as 1 | 2 | 3 | 4, tagCode)) accepted++;
        continue;
      }
      // Skip the expensive data decode when its result would be discarded: a data symbol already held, a block
      // already recovered, or a descriptor/end frame whose descriptor is known.
      const st = this.tiers.get(tier);
      if (st && this.alreadyHave(st, cand.header)) {
        this.lastTier = tier;
        this.framesDecoded++;
        accepted++;
        continue;
      }
      const cal = this.calibFor(tier, image, h, cand.header.version as 1 | 2 | 3 | 4, tagCode);
      if (!cal) continue;
      const tObs = now();
      const obs = tier === probeTier && cal === probeCal ? probe : observe(image, h, layout, cal.channel, cal.centroids);
      if (tier !== probeTier || cal !== probeCal) this.addStage("sampleMs", now() - tObs);
      if (!obs) continue;
      this.acc.observed = true;
      const key = fusionKey(cand.header);
      const prior = this.fusion.get(key) ?? null;
      const tData = now();
      const res = decodeData(obs, cand, prior, {
        kind: this.demodKind,
        ldaMode: this.ldaMode,
        ...(this.demodKind === "lda" ? { lda: this.ldaFor(tier) } : {}),
      });
      this.addStage("rsDecodeMs", now() - tData);
      if (res.payload) {
        this.noteCandidate();
        if (headerCrcMatches(cand.bytes, res.payload)) {
          this.fusion.delete(key);
          this.lastTier = tier;
          if (this.accept(cand.header, res.payload)) accepted++;
          continue;
        }
        this.acc.crcFailedTiles = (this.acc.crcFailedTiles ?? 0) + 1;
      }
      if (res.stats) {
        // decodeData already folded `prior` into res.stats.
        this.fusion.delete(key);
        this.fusion.set(key, res.stats);
        if (this.fusion.size > MAX_FUSION) {
          const oldest = this.fusion.keys().next().value;
          if (oldest !== undefined) this.fusion.delete(oldest);
        }
      }
    }
    return accepted;
  }

  /** True when decoding the data region of a frame with this header cannot add anything. */
  private alreadyHave(st: TierState, h: FrameHeader): boolean {
    if (h.type === "descriptor" || h.type === "end") return st.descriptor !== null;
    if (h.type !== "data") return false;
    if (st.seen.has(`${h.sbn}/${h.esi}`)) return true;
    const dec = st.decoder;
    return dec !== null && h.sbn < dec.blockCount && dec.isBlockComplete(h.sbn);
  }

  private calibrate(image: RgbaImage, h: Homography, tier: GridTier, cand: HeaderCandidate, version: 1 | 2 | 3 | 4, tagCode: 0 | 1 = 0): boolean {
    // The calibration frame's header CRC covers an empty payload; the header RS decode already verified it.
    this.noteCandidate();
    if (!headerCrcMatches(cand.bytes, new Uint8Array(0))) {
      this.acc.crcFailedTiles = (this.acc.crcFailedTiles ?? 0) + 1;
      return false;
    }
    const layout = gridLayout(tier, version, tagCode, this.fecLevelValue);
    const prev = this.calibration.get(tier);
    const pic = calibrationPicture(layout, cand.bytes);
    const tFit = now();
    const fit = fitChannel(image, h, layout, pic, prev?.channel ?? defaultCalibration(), prev?.centroids ?? paletteExcess(tier), true);
    this.addStage("sampleMs", now() - tFit);
    if (!fit || !(fit.channel.rms < MAX_CAL_RMS)) return false;
    this.calibration.set(tier, { channel: fit.channel, centroids: fit.centroids });
    this.lockStream(cand.header.streamId);
    this.lastTier = tier;
    this.framesDecoded++;
    return true;
  }

  // ---------------------------------------------------------------- stream state

  private streamMatches(h: FrameHeader): boolean {
    return this.streamId === null || ctEqual(this.streamId, h.streamId);
  }

  private lockStream(id: Uint8Array): void {
    if (this.streamId === null) this.streamId = id.slice();
  }

  private tierState(tier: Tier): TierState {
    let st = this.tiers.get(tier);
    if (!st) {
      st = { descriptor: null, decoder: null, symbolSize: null, pending: [], seen: new Set() };
      this.tiers.set(tier, st);
    }
    return st;
  }

  /** Accepts a CRC-verified frame payload; its RaptorQ work is timed into the current push. */
  private accept(h: FrameHeader, payload: Uint8Array): boolean {
    const t0 = now();
    try {
      return this.acceptInner(h, payload);
    } finally {
      this.addStage("raptorQMs", now() - t0);
    }
  }

  private acceptInner(h: FrameHeader, payload: Uint8Array): boolean {
    if (!this.streamMatches(h)) return false;
    if (h.type === "calibration") return false;
    this.lockStream(h.streamId);
    this.lastTier = h.tier;
    const st = this.tierState(h.tier);
    // A data frame whose size disagrees with this stream's descriptor is not part of it.
    if (h.type === "data" && st.symbolSize !== null && payload.length !== st.symbolSize) return false;
    this.framesDecoded++;
    if (h.type === "descriptor" || h.type === "end") {
      if (st.descriptor) return true;
      const d = decodeDescriptorPayload(payload);
      if (!d || !ctEqual(d.streamId, h.streamId) || d.tier !== h.tier) return false;
      const oti = decodeOti(d.oti);
      // Grid tiers have a fixed symbol size; a T0 stream names its own (QR_PROFILES), and the descriptor frame
      // itself is padded to exactly that size.
      const sizeOk = h.tier === 0 ? isT0SymbolSize(oti.symbolSize) && payload.length === oti.symbolSize : oti.symbolSize === symbolSizeFor(h.tier, h.version === QUAD_FEC_CODEC_VERSION ? this.fecLevelValue : DEFAULT_FEC_LEVEL) && payload.length === oti.symbolSize;
      if (!sizeOk) return false;
      st.descriptor = d;
      st.decoder = new RaptorQDecoder(oti);
      st.symbolSize = oti.symbolSize;
      const pend = st.pending;
      st.pending = [];
      for (const p of pend) if (p.symbol.length === oti.symbolSize) this.addSymbol(h.tier, st, p.sbn, p.esi, p.symbol);
      return true;
    }
    // data
    const key = `${h.sbn}/${h.esi}`;
    if (st.seen.has(key)) return true;
    this.lossEstimator.accept(h.sbn, h.esi);
    if (!st.decoder) {
      if (st.pending.length < MAX_PENDING) {
        st.pending.push({ sbn: h.sbn, esi: h.esi, symbol: payload.slice() });
        st.seen.add(key);
      }
      return true;
    }
    this.addSymbol(h.tier, st, h.sbn, h.esi, payload);
    return true;
  }

  private addSymbol(tier: Tier, st: TierState, sbn: number, esi: number, symbol: Uint8Array): void {
    const dec = st.decoder;
    if (!dec) return;
    st.seen.add(`${sbn}/${esi}`);
    if (sbn >= dec.blockCount) return;
    dec.add(sbn, esi, symbol);
    if (dec.isComplete() && !this.resultBytes) {
      this.resultBytes = dec.result();
      this.completedTier = tier;
    }
  }

  private updateProgress(): ReceiveProgress {
    let best: { tier: Tier; dec: RaptorQDecoder } | null = null;
    let bestF = -1;
    for (const [tier, st] of this.tiers) {
      if (!st.decoder) continue;
      const f = fractionOf(st.decoder);
      if (this.completedTier === tier || f > bestF) {
        best = { tier, dec: st.decoder };
        bestF = this.completedTier === tier ? 2 : f;
      }
    }
    const p = emptyProgress();
    p.streamId = this.streamId ? this.streamId.slice() : null;
    p.framesSeen = this.framesSeen;
    p.framesDecoded = this.framesDecoded;
    p.recentLoss = this.lossEstimator.loss;
    p.calibrated = this.calibration.size > 0;
    if (best) {
      const dec = best.dec;
      p.tier = best.tier;
      p.symbolSize = this.tiers.get(best.tier)?.symbolSize ?? null;
      p.blockCount = dec.blockCount;
      for (let b = 0; b < dec.blockCount; b++) {
        const k = dec.sourceSymbolCount(b);
        p.symbolsNeeded += k;
        if (dec.isBlockComplete(b)) {
          p.blocksComplete++;
          p.symbolsReceived += k;
        } else {
          p.symbolsReceived += Math.min(k, dec.receivedCount(b));
        }
      }
      p.fraction = this.resultBytes ? 1 : p.symbolsNeeded ? Math.min(0.99, p.symbolsReceived / p.symbolsNeeded) : 0;
    } else {
      for (const [tier, st] of this.tiers) {
        if (st.pending.length > 0 && p.tier === null) p.tier = tier;
      }
      if (p.tier === null) {
        if (this.lastTier !== null) p.tier = this.lastTier;
        else if (this.calibration.size > 0) p.tier = this.calibration.keys().next().value ?? null;
      }
    }
    p.complete = this.resultBytes !== null;
    this._progress = p;
    return p;
  }
}

function fractionOf(dec: RaptorQDecoder): number {
  let need = 0;
  let have = 0;
  for (let b = 0; b < dec.blockCount; b++) {
    const k = dec.sourceSymbolCount(b);
    need += k;
    have += dec.isBlockComplete(b) ? k : Math.min(k, dec.receivedCount(b));
  }
  return need ? have / need : 0;
}

function fusionKey(h: FrameHeader): string {
  return `${h.tier}/${h.type}/${h.sbn}/${h.esi}/${Array.from(h.streamId).join(".")}`;
}

// A candidate can borrow its corners from more than one decoded panel.
// Reused clusters have identical centers, even when both panels show the same data.
function reusesThreeCorners(set: CornerSet, accepted: readonly CornerSet[]): boolean {
  let matches = 0;
  for (const [i, [x, y]] of set.points.entries()) {
    if (accepted.some((prior) => prior.points[i]?.[0] === x && prior.points[i]?.[1] === y)) matches++;
  }
  return matches >= 3;
}

function isImage(img: RgbaImage): boolean {
  return (
    img !== null &&
    typeof img === "object" &&
    Number.isInteger(img.width) &&
    Number.isInteger(img.height) &&
    img.width > 0 &&
    img.height > 0 &&
    img.width * img.height <= 64_000_000 &&
    (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) &&
    img.data.length >= img.width * img.height * 4
  );
}
