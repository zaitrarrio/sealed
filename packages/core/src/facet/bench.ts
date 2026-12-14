/**
 * Optical benchmark (shared by the web page, the phone screen and the CLI).
 *
 * One device shows a looping, unencrypted test stream of deterministic bytes; the other films it. The file
 * name carries the seed and size, so the receiver regenerates the expected bytes and checks the result without
 * any prior agreement — "show, then film" with nothing to pair or type. The meter records what each stage of
 * the pipeline achieved, so a failed run says where it failed: the camera saw no codes, codes were seen but none
 * were Sealed frames, frames arrived but too slowly, or everything arrived but did not verify.
 *
 * The film path does not choose a modem or an inner FEC level. One camera feeds QR text and pixels; the meter
 * tries the patch modem, the learned modem and the colour-grid decoder, and probes FEC-1, then FEC-0, then
 * FEC-2 until a grid or palette frame decodes. Callers that already know the level (the self-test, which
 * generated the stream) pass `fecLevel` and the probe stays off, so a full matrix still times each protocol
 * on its own.
 */
import { sha256 } from "../crypto/primitives";
import { ctEqual } from "../bytes";
import { FacetReceiver } from "./receiver";
import { openOpticalEnvelope, prepareBroadcastStream, type QrStreamOptions } from "./optical";
import type { FacetSender } from "./sender";
import { TIERS, isPaletteTier } from "./tiers";
import type { FecLevel, ReceiveMetrics, RgbaImage, Tier } from "./types";
import type { GridFrameDecoder, NativePixelFormat } from "./native";
import type { DemodKind, LdaMode } from "./demod-lda";
import { PatchSender, PatchReceiver } from "./patch-stream";
import { LearnedTransferSender, LearnedTransferReceiver } from "./learned-transfer";
import { PATCH_PAYLOAD_BYTES, rawToRgba } from "./patch-modem";
import { LEARNED_PAYLOAD_BYTES } from "./learned-waveform";

const NAME = /^sealed-bench-(\d{1,10})-(\d{1,9})\.bin$/;

/** Historical default first, then the other codec-v4 levels. Same order as a live receive. */
const FEC_PROBE_ORDER: readonly FecLevel[] = [1, 0, 2];

/** Colour-grid and palette streams: the frame header carries the tier, not the inner FEC level. */
function usesInnerFec(tier: Tier | null): boolean {
  return tier === 1 || tier === 2 || tier === 3 || (tier !== null && isPaletteTier(tier));
}

/** Wall time, independent of the meter clock (which a loopback bench may simulate). */
function realNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
export const BENCHMARK_SIZES = [16 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024, 10 * 1024 * 1024] as const;

/**
 * Phase 0 receive-path metrics aggregated over a run (Phase 3a Timing bench). Every mean is over the pushes
 * that produced a measurement; totals and the max are over the whole run. Null means the stage never ran on
 * that path — the native decoder path, for example, never runs the JavaScript detector, so its stage times
 * and corner error are null rather than guessed.
 */
export interface TimingMetricsSummary {
  /** Pushes that produced a measurement. */
  pushes: number;
  /** Pushes where at least one frame was accepted (the pipeline held the stream). */
  lockedPushes: number;
  /** Pushes that accepted two frames at once (dual-code runs). */
  twoCodePushes: number;
  /** Most frames accepted in one push. */
  maxCodesPerPush: number;
  /** Mean wall time per receive stage, ms (null when the stage never ran). */
  detectMs: number | null;
  sampleMs: number | null;
  rsDecodeMs: number | null;
  raptorQMs: number | null;
  /** Mean RMS reprojection error of the fitted homography, px. */
  cornerErrorPx: number | null;
  /** Total candidate frames whose header/payload CRC failed after RS decode. */
  crcFailedTiles: number;
  /** Longest run of image frames with zero usable grid cells. */
  maxZeroTileStreak: number;
  /** Mean code width in sensor pixels per grid cell. */
  pixelsPerCell: number | null;
  /** Mean JS decode time per camera frame, ms. */
  decodeMsPerFrame: number | null;
}

function emptyMetricsAggregate(): TimingMetricsSummary & {
  detectSum: number;
  detectN: number;
  sampleSum: number;
  sampleN: number;
  rsSum: number;
  rsN: number;
  rqSum: number;
  rqN: number;
  cornerSum: number;
  cornerN: number;
  ppcSum: number;
  ppcN: number;
  decodeSum: number;
  decodeN: number;
} {
  return {
    pushes: 0,
    lockedPushes: 0,
    twoCodePushes: 0,
    maxCodesPerPush: 0,
    detectMs: null,
    sampleMs: null,
    rsDecodeMs: null,
    raptorQMs: null,
    cornerErrorPx: null,
    crcFailedTiles: 0,
    maxZeroTileStreak: 0,
    pixelsPerCell: null,
    decodeMsPerFrame: null,
    detectSum: 0,
    detectN: 0,
    sampleSum: 0,
    sampleN: 0,
    rsSum: 0,
    rsN: 0,
    rqSum: 0,
    rqN: 0,
    cornerSum: 0,
    cornerN: 0,
    ppcSum: 0,
    ppcN: 0,
    decodeSum: 0,
    decodeN: 0,
  };
}

/** Deterministic test bytes (xorshift32 from `seed`). */
export function benchmarkPayload(seed: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0 || 0x9e3779b9;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

export function benchmarkFileName(seed: number, size: number): string {
  return `sealed-bench-${seed >>> 0}-${size}.bin`;
}

export function parseBenchmarkFileName(name: string): { seed: number; size: number } | null {
  const m = NAME.exec(name);
  return m ? { seed: Number(m[1]), size: Number(m[2]) } : null;
}

export interface BenchmarkStream {
  sender: FacetSender | PatchSender | LearnedTransferSender;
  seed: number;
  size: number;
  tier: Tier;
  fecLevel: FecLevel;
  /** T0 only: bytes per QR code and display refreshes per frame at 60 Hz. */
  qr: { symbolSize: number; holdRefreshes60: number };
}

/** The sender side: a looping Broadcast stream of benchmark bytes. Incompressible, so size = bytes on screen. */
export async function prepareBenchmarkStream(o: { size: number; tier: Tier; seed?: number; qr?: QrStreamOptions; apriltag?: boolean; fecLevel?: FecLevel }): Promise<BenchmarkStream> {
  const seed = (o.seed ?? Math.floor(Math.random() * 0xffffffff)) >>> 0;
  const data = benchmarkPayload(seed, o.size);
  const qr = { symbolSize: o.qr?.symbolSize ?? TIERS[0].symbolSize, holdRefreshes60: o.qr?.holdRefreshes60 ?? TIERS[0].holdRefreshes60 };
  if (o.tier === 5) {
    const sender = new LearnedTransferSender(data, seed);
    return { sender, seed, size: o.size, tier: 5, fecLevel: 1, qr };
  }
  if (o.tier === 4) {
    const sender = new PatchSender(data, seed);
    return { sender, seed, size: o.size, tier: 4, fecLevel: 1, qr };
  }
  const { sender } = await prepareBroadcastStream({
    files: [{ path: benchmarkFileName(seed, o.size), mediaType: "application/octet-stream", size: o.size, data }],
    tier: o.tier,
    ...(o.tier === 0 ? { qr } : {}),
    ...(o.apriltag === true ? { apriltag: true } : {}),
    ...(o.fecLevel !== undefined ? { fecLevel: o.fecLevel } : {}),
  });
  return { sender, seed, size: o.size, tier: o.tier, fecLevel: o.fecLevel ?? 1, qr };
}

/** Where the run got to; the first stage that did not happen is where to look. */
export type BenchmarkStage = "no-input" | "no-sealed-frames" | "receiving" | "complete" | "verified" | "failed";

export interface BenchmarkReport {
  stage: BenchmarkStage;
  /** Human summary of the stage, for the UI. */
  verdict: string;
  tier: Tier | null;
  /**
   * Inner FEC locked from the stream. Null for QR, T4 and T5, and until a colour-grid or palette frame
   * decodes. A pinned run (self-test) reports the level it was given once that tier is known.
   */
  fecLevel: FecLevel | null;
  /** Bytes per frame (per QR code for T0) of the stream received. */
  symbolSize: number | null;
  payloadBytes: number | null;
  /** Capture inputs given to the meter: camera frames (image path) or detector reads (code path). */
  inputs: number;
  /** Inputs that were valid Sealed frames of this stream. */
  validFrames: number;
  symbolsReceived: number;
  symbolsNeeded: number;
  fraction: number;
  elapsedMs: number;
  /** From the first input to the first valid frame. */
  timeToFirstFrameMs: number | null;
  inputsPerSecond: number;
  validFramesPerSecond: number;
  /** Payload bytes per second, counted from the first valid frame to completion (or to now). */
  goodputBytesPerSecond: number;
  /** Estimated loss fraction (missed / total symbols), null until enough frames arrive. */
  recentLoss?: number | null;
  /** Measured decode time per camera frame (image path only). */
  decodeMsPerFrame: number | null;
  /** Which decoder handled camera frames: the native module (ADR-0023) or the JavaScript one. */
  decoder: "native" | "javascript" | null;
  /** Phase 0 receive-path instrumentation from the grid receiver (absent on patch/learned runs). */
  metrics?: ReceiveMetrics;
  /** Phase 3a: Sealed frames seen by the grid receiver (framesDecoded/framesSeen = codeword success). */
  framesSeen?: number;
  /** Phase 3a: fraction of pushes that accepted at least one frame. */
  lockRate?: number;
  /** Phase 3a: fraction of seen Sealed frames whose RS codewords all decoded. */
  codewordSuccess?: number;
  /** Phase 3a: Phase 0 metrics aggregated over the run (null until a grid push measures). */
  metricsSummary?: TimingMetricsSummary | null;
  verified: boolean | null;
  error: string | null;
  device?: string;
}

/** Records one receive. Feed it camera frames (`pushImage`) or a platform detector's reads (`pushCode`). */
export class BenchmarkMeter {
  private readonly receiver: FacetReceiver;
  private readonly patchReceiver = new PatchReceiver();
  private readonly learnedReceiver = new LearnedTransferReceiver();
  private inputs = 0;
  private startedAt: number | null = null;
  private firstValidAt: number | null = null;
  private completeAt: number | null = null;
  private lastValid = 0;
  private verified: boolean | null = null;
  private error: string | null = null;
  private payloadBytes: number | null = null;
  private finishing: Promise<void> | null = null;
  private native: GridFrameDecoder | null = null;
  private nativeMs: number[] = [];
  /** Meter-clock time the native decoder last returned a frame (null when it never has). */
  private lastNativeFrameAt: number | null = null;
  /** Phase 3a aggregate of the Phase 0 metrics, accumulated in `track()` (see below). */
  private readonly metricAgg = emptyMetricsAggregate();
  /** True when the caller named the FEC level. The film path leaves this false and detects it. */
  private fecPinned = false;
  /** Set once a colour-grid or palette frame decodes. Patch packets do not lock it. */
  private fecLocked: FecLevel | null = null;
  /** JavaScript path: frames since the last grid accept, so the probe rotates one level per frame. */
  private probeMisses = 0;
  /** Native path: unlocked FEC probe index. One level per camera frame, so a miss is one scan. */
  private nativeProbe = 0;
  /** Native misses in a row. The JavaScript fallback runs every third, so a QR stream is not stalled on it. */
  private nativeMisses = 0;
  /** AprilTag experiment. Applied only at FEC-1; a v4 stream stays on the sealed tracker. */
  private apriltag = false;
  /** Last AprilTag flag sent to the native decoder. Re-sending `false` would reset its tracker every frame. */
  private nativeApriltag: boolean | null = null;

  constructor(opts: (() => number) | { now?: () => number; demod?: DemodKind; ldaMode?: LdaMode; apriltag?: boolean; fecLevel?: FecLevel } = {}) {
    const o = typeof opts === "function" ? null : opts;
    const now = typeof opts === "function" ? opts : (opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now())));
    this.now = now;
    this.apriltag = o?.apriltag === true;
    if (o?.fecLevel !== undefined) {
      this.fecPinned = true;
      this.fecLocked = o.fecLevel;
    }
    const tags = this.apriltag && (this.fecLocked ?? 1) === 1;
    this.receiver = new FacetReceiver({
      ...(o?.demod ? { demod: o.demod } : {}),
      ...(o?.ldaMode ? { ldaMode: o.ldaMode } : {}),
      ...(tags ? { apriltag: true } : {}),
      ...(this.fecLocked !== null ? { fecLevel: this.fecLocked } : {}),
    });
  }

  private readonly now: () => number;

  /** Cell classifier for grid tiers (Phase 1b); takes effect on the next frame, on both the JavaScript receiver and the attached native decoder (ABI 3). */
  setDemod(kind: DemodKind, mode?: LdaMode): void {
    this.receiver.setDemod(kind, mode);
    this.native?.setDemod?.(kind);
  }

  /** AprilTag tracking experiment (Phase 4); takes effect on the next frame, on both the JavaScript receiver and the attached native decoder (ABI 4). */
  setApriltag(enabled: boolean): void {
    this.apriltag = enabled;
    this.applyLevel(this.fecLocked ?? this.receiver.fecLevel);
  }

  /**
   * Pins the inner FEC level for a run that already knows it (self-test, a replay of a known stream).
   * The film path does not call this: `pushImage` / `pushRaw` probe until a grid or palette frame decodes.
   */
  setFecLevel(level: FecLevel): void {
    this.fecPinned = true;
    this.fecLocked = level;
    this.applyLevel(level);
  }
  get fecLevel(): FecLevel {
    return this.receiver.fecLevel;
  }

  /** Phase 3a: the run's aggregated Phase 0 metrics, or null until a grid push has measured. */
  metricsSummary(): TimingMetricsSummary | null {
    const a = this.metricAgg;
    if (a.pushes === 0) return null;
    // Decode time per frame is the active path's cost: the native decoder's push time when attached (the
    // JavaScript receiver never decodes on that path), else the JavaScript receiver's mean.
    const nativeDecodeMs =
      this.native && this.nativeMs.length ? this.nativeMs.reduce((x, y) => x + y, 0) / this.nativeMs.length : null;
    return {
      pushes: a.pushes,
      lockedPushes: a.lockedPushes,
      twoCodePushes: a.twoCodePushes,
      maxCodesPerPush: a.maxCodesPerPush,
      detectMs: a.detectN ? a.detectSum / a.detectN : null,
      sampleMs: a.sampleN ? a.sampleSum / a.sampleN : null,
      rsDecodeMs: a.rsN ? a.rsSum / a.rsN : null,
      raptorQMs: a.rqN ? a.rqSum / a.rqN : null,
      cornerErrorPx: a.cornerN ? a.cornerSum / a.cornerN : null,
      crcFailedTiles: a.crcFailedTiles,
      maxZeroTileStreak: a.maxZeroTileStreak,
      pixelsPerCell: a.ppcN ? a.ppcSum / a.ppcN : null,
      decodeMsPerFrame: nativeDecodeMs ?? (a.decodeN ? a.decodeSum / a.decodeN : null),
    };
  }

  get complete(): boolean {
    return this.completeAt !== null || this.learnedReceiver.complete || this.patchReceiver.complete;
  }

  pushCode(content: string | Uint8Array): void {
    this.inputs++;
    this.track(() => this.receiver.pushQrCode(content, this.now()));
  }

  pushImage(image: RgbaImage): void {
    const t0 = this.now();
    const realT0 = realNow();
    if (this.startedAt === null) this.startedAt = t0;

    const native = this.native;
    if (native) {
      this.inputs++;
      // A T5 stream never locks a grid FEC level. Once the learned modem has a packet, stay on it
      // so the rest of the run is not a native scan on every camera frame.
      if (this.learnedSettled() && this.takeLearned(image, t0)) return;
      const frames = this.readNativeFrames(() => native.push(image));
      // Decode time is wall time, never the meter clock: the loopback bench runs the meter on a simulated
      // clock (one display frame per tick), so `this.now() - t0` would read 0 there and the Timing
      // report's compute-bound goodput would read 0. The receiver's own stage timing already uses real
      // time (receiver.ts `now()`); the native decoder's must too.
      this.nativeMs.push(realNow() - realT0);
      if (this.nativeMs.length > 120) this.nativeMs.shift();
      if (frames.length > 0) this.lastNativeFrameAt = t0;

      let patchOk = false;
      const gridFrames: Uint8Array[] = [];
      for (const f of frames) {
        if (f.length === 55) {
          if (this.patchReceiver.pushPacketBytes(f, t0)) {
            patchOk = true;
          }
        } else {
          gridFrames.push(f);
        }
      }

      if (patchOk) {
        this.notePatch(t0);
        return;
      }

      if (gridFrames.length > 0) {
        this.track(() => {
          let p = this.receiver.progress;
          for (const f of gridFrames) p = this.receiver.pushFrameBytes(f, this.now());
          return p;
        });
        return;
      }

      // Native grid covers T1–T4 only. A miss can still be a T5 learned frame. The JavaScript
      // fallback is expensive, so it runs every third miss — a QR stream stays on the platform detector.
      if (this.shouldTryJsFallback()) {
        if (this.takeLearned(image, t0)) return;
        if (this.jsFallbackSettled()) return;
        this.trackJsGrid(image);
      }
      return;
    }

    // Native not available: try baseline patch modem (T4), then learned receiver (T5), then grid/QR (T0-T3)
    this.inputs++;
    if (this.patchReceiver.pushImage(image, t0)) {
      this.notePatch(t0);
      return;
    }

    if (this.takeLearned(image, t0)) return;

    this.pushJsGrid(image);
  }

  /** A raw camera buffer for the native decoder (no RGBA conversion); falls back to `pushImage` semantics without one. */
  pushRaw(data: Uint8Array, width: number, height: number, stride: number, format: NativePixelFormat): void {
    const t0 = this.now();
    const realT0 = realNow();
    if (this.startedAt === null) this.startedAt = t0;

    const native = this.native;
    if (native) {
      this.inputs++;
      if (this.learnedSettled()) {
        const rgba = rawToRgba(data, width, height, stride, format, 720);
        if (this.takeLearned(rgba, t0)) return;
      }
      const frames = this.readNativeFrames(() => native.pushRaw(data, width, height, stride, format));
      // Wall time, never the meter clock — see pushImage.
      this.nativeMs.push(realNow() - realT0);
      if (this.nativeMs.length > 120) this.nativeMs.shift();
      if (frames.length > 0) this.lastNativeFrameAt = t0;

      let patchOk = false;
      const gridFrames: Uint8Array[] = [];
      for (const f of frames) {
        if (f.length === 55) {
          if (this.patchReceiver.pushPacketBytes(f, t0)) {
            patchOk = true;
          }
        } else {
          gridFrames.push(f);
        }
      }

      if (patchOk) {
        this.notePatch(t0);
        return;
      }

      if (gridFrames.length > 0) {
        this.track(() => {
          let p = this.receiver.progress;
          for (const f of gridFrames) p = this.receiver.pushFrameBytes(f, this.now());
          return p;
        });
        return;
      }

      // Native grid covers T1–T4 only. A miss can still be a T5 learned frame. Converting the raw
      // frame and running the JavaScript detector waits for every third miss, so QR detection is not
      // stuck behind that work on every camera frame.
      if (this.shouldTryJsFallback()) {
        const rgba = rawToRgba(data, width, height, stride, format, 720);
        if (this.takeLearned(rgba, t0)) return;
        if (this.jsFallbackSettled()) return;
        this.trackJsGrid(rgba);
      }
      return;
    }

    // Fallback if native is unavailable: downscale raw buffer and run pure JS decoders
    this.inputs++;
    const img = rawToRgba(data, width, height, stride, format, 720);
    if (this.patchReceiver.pushImage(img, t0)) {
      this.notePatch(t0);
      return;
    }

    if (this.takeLearned(img, t0)) return;
    this.pushJsGrid(img);
  }

  /** Colour-grid tier (T1–T3) already locked from native frames. */
  private gridLocked(): boolean {
    const tier = this.receiver.progress.tier;
    return tier !== null && tier > 0;
  }

  private notePatch(t0: number): void {
    if (this.firstValidAt === null) this.firstValidAt = t0;
    if (this.patchReceiver.complete) {
      this.completeAt ??= t0;
      this.verified = this.patchReceiver.progress.verified;
      this.payloadBytes = this.patchReceiver.progress.payloadBytes;
    }
  }

  /** T5 has packets and neither the patch modem nor a colour grid has. */
  private learnedSettled(): boolean {
    return this.learnedReceiver.progress.packetsReceived > 0 && this.patchReceiver.progress.packetsReceived === 0 && !this.gridLocked();
  }

  /**
   * T5 learned modem. The native decoder stops at T4, so a native miss still reaches this receiver.
   * Returns true only when a packet decoded; anchor-only frames keep falling through to the colour-grid decoder.
   */
  private takeLearned(image: RgbaImage, t0: number): boolean {
    if (this.patchReceiver.progress.packetsReceived > 0 || this.gridLocked()) return false;
    const ok = this.learnedReceiver.pushImage(image, t0);
    if (ok) this.noteLearned(t0);
    return ok;
  }

  private noteLearned(t0: number): void {
    if (this.firstValidAt === null) this.firstValidAt = t0;
    if (this.learnedReceiver.complete) {
      this.completeAt ??= t0;
      this.verified = this.learnedReceiver.progress.verified;
      this.payloadBytes = this.learnedReceiver.progress.payloadBytes;
    }
  }

  /** Decodes colour-grid and T4 frames with the native module. T5 still uses the learned receiver. */
  useNative(decoder: GridFrameDecoder): void {
    this.native = decoder;
    this.nativeApriltag = null;
    this.applyLevel(this.fecLocked ?? this.receiver.fecLevel);
    this.receiver.setGridFromImages(false);
  }

  /** FEC is known once the caller pinned it or a grid/palette frame has decoded. */
  private fecKnown(): boolean {
    return this.fecPinned || this.fecLocked !== null;
  }

  /** Puts one inner-FEC level on the JavaScript receiver and the native decoder. AprilTag only at FEC-1. */
  private applyLevel(level: FecLevel): void {
    this.receiver.setFecLevel(level);
    this.native?.setFec?.(level);
    const tags = this.apriltag && level === 1;
    if (this.receiver.apriltag !== tags) this.receiver.setApriltag(tags);
    if (this.nativeApriltag !== tags) {
      this.native?.setApriltag?.(tags);
      this.nativeApriltag = this.native ? tags : null;
    }
  }

  /**
   * Native decode at the locked level, or at one probe level per frame (FEC-1, then 0, then 2).
   * A patch packet (55 bytes) is T4 and does not depend on FEC, so it returns without locking a level
   * or advancing the probe. A longer frame is a colour grid or palette and locks the level that produced it.
   */
  private readNativeFrames(push: () => Uint8Array[]): Uint8Array[] {
    const level = this.fecKnown()
      ? (this.fecLocked ?? this.receiver.fecLevel)
      : FEC_PROBE_ORDER[this.nativeProbe % FEC_PROBE_ORDER.length]!;
    this.applyLevel(level);
    const frames = push();
    if (frames.some((f) => f.length !== 55)) {
      this.fecLocked = level;
      return frames;
    }
    if (frames.length === 0 && !this.fecKnown()) this.nativeProbe++;
    return frames;
  }

  /** True when this miss should pay for the JavaScript fallback. Once T5 has a packet, every frame does. */
  private shouldTryJsFallback(): boolean {
    this.nativeMisses++;
    return this.learnedSettled() || this.nativeMisses % FEC_PROBE_ORDER.length === 0;
  }

  /** JavaScript grid path: one unlocked FEC level per frame, then lock the level that accepts a frame. */
  private prepareJsProbe(): void {
    if (this.fecKnown()) return;
    const level = FEC_PROBE_ORDER[this.probeMisses % FEC_PROBE_ORDER.length]!;
    this.applyLevel(level);
  }

  private finishJsProbe(framesBefore: number): void {
    if (this.fecKnown() || this.completeAt !== null) return;
    const tier = this.receiver.progress.tier;
    const gained = this.receiver.progress.framesDecoded > framesBefore;
    if (gained && usesInnerFec(tier)) this.fecLocked = this.receiver.fecLevel;
    else this.probeMisses++;
  }

  /** One JavaScript grid decode, probing FEC when the level is not yet known. */
  private pushJsGrid(image: RgbaImage): void {
    this.prepareJsProbe();
    const before = this.receiver.progress.framesDecoded;
    this.track(() => this.receiver.push(image, this.now()));
    this.finishJsProbe(before);
  }

  /**
   * True when the native decoder owns the stream and the JavaScript fallback should stay out of the way:
   * the descriptor is known (symbols count) and the native decoder returned a frame within the last 2 s.
   * False before the descriptor lands, or when the native decoder has gone quiet — both states where a
   * missed frame may be the calibration/descriptor the stream needs, or the whole run.
   */
  private jsFallbackSettled(): boolean {
    if (this.receiver.progress.symbolsNeeded === 0) return false;
    if (this.lastNativeFrameAt === null) return false;
    return this.now() - this.lastNativeFrameAt <= 2000;
  }

  /**
   * One JavaScript grid attempt at `image`. `useNative` turns grid-from-images off (native owns grid), so
   * re-enable it just for this call; `push` is synchronous, so the flag is restored before returning.
   */
  private trackJsGrid(image: RgbaImage): void {
    this.receiver.setGridFromImages(true);
    try {
      this.pushJsGrid(image);
    } finally {
      this.receiver.setGridFromImages(false);
    }
  }

  /**
   * One counted grid receive. `inputs` is counted once per entry point (`pushCode`, `pushImage`,
   * `pushRaw` increment before calling here) — this method must NOT increment it, or every image that
   * reaches the grid receiver counts twice and the meter's inputs-per-second (and any goodput derived
   * from the input count) reads 2×. (Found by the Phase 3a Timing bench: 9 sender ticks read as 16 inputs.)
   */
  private track(push: () => { framesDecoded: number; complete: boolean }): void {
    const t = this.now();
    if (this.startedAt === null) this.startedAt = t;
    if (this.completeAt !== null) return;
    const prevDecoded = this.receiver.progress.framesDecoded;
    const p = push();
    this.accumulateMetrics(p.framesDecoded - prevDecoded);
    if (p.framesDecoded > this.lastValid) {
      this.lastValid = p.framesDecoded;
      if (this.firstValidAt === null) this.firstValidAt = t;
    }
    if (p.complete) {
      this.completeAt = t;
      this.finishing = this.verify();
    }
  }

  /**
   * Phase 3a: folds one grid push into the run's Phase 0 aggregate. Lock/two-code counts come from the
   * frames-accepted delta, so they work on both the JavaScript and the native decoder paths; stage times,
   * corner error and pixels-per-cell are sampled only when the push measured them (the native path never
   * runs the JavaScript detector, so its stage means stay null). `crcFailedTiles` is the last frame's count
   * on a multi-frame (dual) push, so a dual push undercounts it by at most one frame's worth.
   */
  private accumulateMetrics(framesAccepted: number): void {
    const a = this.metricAgg;
    const m = this.receiver.measure();
    const mt = m.metrics;
    a.pushes++;
    if (framesAccepted >= 1) a.lockedPushes++;
    if (framesAccepted >= 2) a.twoCodePushes++;
    if (framesAccepted > a.maxCodesPerPush) a.maxCodesPerPush = framesAccepted;
    const st = mt.stageTimes;
    if (st) {
      if (st.detectMs !== null) {
        a.detectSum += st.detectMs;
        a.detectN++;
      }
      if (st.sampleMs !== null) {
        a.sampleSum += st.sampleMs;
        a.sampleN++;
      }
      if (st.rsDecodeMs !== null) {
        a.rsSum += st.rsDecodeMs;
        a.rsN++;
      }
      if (st.raptorQMs !== null) {
        a.rqSum += st.raptorQMs;
        a.rqN++;
      }
    }
    if (mt.cornerErrorPx !== null) {
      a.cornerSum += mt.cornerErrorPx;
      a.cornerN++;
    }
    if (mt.crcFailedTiles !== null) a.crcFailedTiles += mt.crcFailedTiles;
    if (mt.zeroTileStreak > a.maxZeroTileStreak) a.maxZeroTileStreak = mt.zeroTileStreak;
    // Pixels per cell is the active decoder's measurement: the native decoder's on the native path (the
    // JavaScript receiver never measures it there), else the receiver's.
    const nativePpc = this.native?.pixelsPerCell;
    const ppc = nativePpc !== undefined && Number.isFinite(nativePpc) && nativePpc > 0 ? nativePpc : m.pixelsPerCell;
    if (Number.isFinite(ppc)) {
      a.ppcSum += ppc;
      a.ppcN++;
    }
    if (Number.isFinite(m.decodeMsPerFrame)) {
      a.decodeSum += m.decodeMsPerFrame;
      a.decodeN++;
    }
  }

  /** Resolves once a completed stream has been opened and checked. */
  async finished(): Promise<void> {
    await this.finishing;
  }

  private async verify(): Promise<void> {
    try {
      const opened = await openOpticalEnvelope(this.receiver, {});
      const file = opened.files[0];
      const spec = file ? parseBenchmarkFileName(file.entry.path) : null;
      if (!file || !spec) throw new Error("this stream is not a Sealed benchmark");
      this.payloadBytes = spec.size;
      this.verified = file.data.length === spec.size && ctEqual(sha256(file.data), sha256(benchmarkPayload(spec.seed, spec.size)));
    } catch (e) {
      this.verified = false;
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  report(): BenchmarkReport {
    const t = this.completeAt ?? this.now();
    const elapsed = this.startedAt === null ? 0 : t - this.startedAt;
    const secs = elapsed / 1000;

    const learnedProg = this.learnedReceiver.progress;
    const patchProg = this.patchReceiver.progress;
    const grid = this.receiver.progress;
    const gridActive = grid.framesDecoded > 0 || (grid.tier !== null && grid.tier > 0);
    const patchActive = patchProg.packetsReceived > 0 || patchProg.complete;
    const learnedActive = learnedProg.packetsReceived > 0 || learnedProg.complete;
    // Anchor hits are shared by T4 and T5. A tier wins once it has packets; anchors only count while nothing else has.
    if (learnedActive || (learnedProg.isLocked && !patchActive && !gridActive)) {
      const stage: BenchmarkStage =
        this.inputs === 0
          ? "no-input"
          : learnedProg.verified === true
            ? "verified"
            : learnedProg.verified === false
              ? "failed"
              : learnedProg.complete
                ? "complete"
                : "receiving";

      return {
        stage,
        verdict:
          stage === "verified"
            ? "Received and verified byte for byte via T5 Learned Optical Modem."
            : learnedProg.packetsReceived > 0
              ? `Locked: T5 Learned Optical Modem (${learnedProg.packetsReceived} packets, ${learnedProg.glareErasures} erasures, GMI ${learnedProg.meanGmi.toFixed(2)}, goodput ${(learnedProg.goodputBytesPerSecond / 1024).toFixed(1)} KB/s)`
              : "Transmission locked: T5 Learned Optical Modem (anchors acquired)",
        tier: 5,
        fecLevel: null,
        symbolSize: LEARNED_PAYLOAD_BYTES,
        payloadBytes: learnedProg.payloadBytes,
        inputs: this.inputs,
        validFrames: learnedProg.packetsReceived,
        symbolsReceived: learnedProg.packetsReceived,
        symbolsNeeded: learnedProg.packetsNeeded,
        fraction: learnedProg.fraction,
        elapsedMs: Math.round(elapsed),
        timeToFirstFrameMs: this.firstValidAt === null || this.startedAt === null ? null : Math.round(this.firstValidAt - this.startedAt),
        inputsPerSecond: secs > 0 ? this.inputs / secs : 0,
        validFramesPerSecond: secs > 0 ? learnedProg.packetsReceived / secs : 0,
        goodputBytesPerSecond: learnedProg.goodputBytesPerSecond,
        recentLoss: null,
        decodeMsPerFrame: this.nativeMs.length ? this.nativeMs.reduce((a, b) => a + b, 0) / this.nativeMs.length : null,
        decoder: "javascript",
        verified: learnedProg.verified,
        error: this.error,
      };
    }

    if (patchActive || (patchProg.isLocked && !gridActive)) {
      const stage: BenchmarkStage =
        this.inputs === 0
          ? "no-input"
          : patchProg.verified === true
            ? "verified"
            : patchProg.verified === false
              ? "failed"
              : patchProg.complete
                ? "complete"
                : "receiving";

      return {
        stage,
        verdict:
          stage === "verified"
            ? "Received and verified byte for byte via T4 Monochrome Patch Modem."
            : patchProg.packetsReceived > 0
              ? `Locked: T4 Monochrome Patch Modem (${patchProg.packetsReceived} packets, ${patchProg.glareErasures} erasures, goodput ${(patchProg.goodputBytesPerSecond / 1024).toFixed(1)} KB/s)`
              : "Transmission locked: T4 Monochrome Patch Modem (anchors acquired)",
        tier: 4,
        fecLevel: null,
        symbolSize: PATCH_PAYLOAD_BYTES,
        payloadBytes: patchProg.payloadBytes,
        inputs: this.inputs,
        validFrames: patchProg.packetsReceived,
        symbolsReceived: patchProg.packetsReceived,
        symbolsNeeded: patchProg.packetsNeeded,
        fraction: patchProg.fraction,
        elapsedMs: Math.round(elapsed),
        timeToFirstFrameMs: this.firstValidAt === null || this.startedAt === null ? null : Math.round(this.firstValidAt - this.startedAt),
        inputsPerSecond: secs > 0 ? this.inputs / secs : 0,
        validFramesPerSecond: secs > 0 ? patchProg.packetsReceived / secs : 0,
        goodputBytesPerSecond: patchProg.goodputBytesPerSecond,
        recentLoss: null,
        decodeMsPerFrame: this.nativeMs.length ? this.nativeMs.reduce((a, b) => a + b, 0) / this.nativeMs.length : null,
        decoder: this.native ? "native" : "javascript",
        verified: patchProg.verified,
        error: this.error,
      };
    }

    const p = this.receiver.progress;
    const tier = p.tier;
    // Before the manifest is opened, estimate payload from the symbols the stream needs.
    const symbolSize = p.symbolSize ?? (tier !== null ? TIERS[tier].symbolSize : 0);
    const bytes = this.payloadBytes ?? (p.symbolsNeeded ? p.symbolsNeeded * symbolSize : 0);
    const activeSecs = this.firstValidAt === null ? 0 : (t - this.firstValidAt) / 1000;
    const goodput = activeSecs > 0 ? (bytes * Math.min(1, p.fraction)) / activeSecs : 0;
    const stage: BenchmarkStage =
      this.inputs === 0
        ? "no-input"
        : this.verified === true
          ? "verified"
          : this.verified === false
            ? "failed"
            : this.completeAt !== null
              ? "complete"
              : p.framesDecoded === 0
                ? "no-sealed-frames"
                : "receiving";
    const m = this.receiver.measure();
    const summary = this.metricsSummary();
    return {
      stage,
      verdict: verdictFor(stage, this.error),
      tier,
      fecLevel: usesInnerFec(tier) ? this.fecLocked : null,
      symbolSize: p.symbolSize,
      payloadBytes: this.payloadBytes,
      inputs: this.inputs,
      validFrames: p.framesDecoded,
      symbolsReceived: p.symbolsReceived,
      symbolsNeeded: p.symbolsNeeded,
      fraction: p.fraction,
      elapsedMs: Math.round(elapsed),
      timeToFirstFrameMs: this.firstValidAt === null || this.startedAt === null ? null : Math.round(this.firstValidAt - this.startedAt),
      inputsPerSecond: secs > 0 ? this.inputs / secs : 0,
      validFramesPerSecond: secs > 0 ? p.framesDecoded / secs : 0,
      goodputBytesPerSecond: Math.round(goodput),
      recentLoss: p.recentLoss,
      decodeMsPerFrame: this.native ? (this.nativeMs.length ? Math.round(this.nativeMs.reduce((a, b) => a + b, 0) / this.nativeMs.length) : null) : m.decodeMsPerFrame > 0 ? Math.round(m.decodeMsPerFrame) : null,
      decoder: this.native ? "native" : m.decodeMsPerFrame > 0 ? "javascript" : null,
      metrics: m.metrics,
      framesSeen: p.framesSeen,
      lockRate: summary && summary.pushes > 0 ? summary.lockedPushes / summary.pushes : 0,
      codewordSuccess: p.framesSeen > 0 ? p.framesDecoded / p.framesSeen : 0,
      metricsSummary: summary,
      verified: this.verified,
      error: this.error,
    };
  }
}

function verdictFor(stage: BenchmarkStage, error: string | null): string {
  switch (stage) {
    case "no-input":
      return "Nothing captured yet. Is the camera running?";
    case "no-sealed-frames":
      return "The camera is running but has not read a Sealed frame. Fill more of the view with the other screen, raise its brightness, or hold steadier.";
    case "receiving":
      return "Receiving.";
    case "complete":
      return "All data received; checking it.";
    case "verified":
      return "Received and verified byte for byte.";
    case "failed":
      return `Received, but it did not verify: ${error ?? "the data differs"}.`;
  }
}

/** Plain-text report for copying into an issue or a chat. */
export function formatBenchmarkReport(r: BenchmarkReport): string {
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
  const lines = [
    `Sealed optical benchmark — ${r.stage}`,
    r.verdict,
    `tier            T${r.tier ?? "?"}${usesInnerFec(r.tier) && r.fecLevel !== null ? ` · FEC-${r.fecLevel}` : ""}${r.symbolSize ? ` · ${r.symbolSize} B per ${r.tier === 0 ? "code" : "frame"}` : ""}`,
    `payload         ${r.payloadBytes !== null ? kb(r.payloadBytes) : "unknown yet"}`,
    `elapsed         ${(r.elapsedMs / 1000).toFixed(1)} s`,
    `first frame     ${r.timeToFirstFrameMs !== null ? `${(r.timeToFirstFrameMs / 1000).toFixed(1)} s` : "none"}`,
    `inputs          ${r.inputs} (${r.inputsPerSecond.toFixed(1)}/s)`,
    `valid frames    ${r.validFrames} (${r.validFramesPerSecond.toFixed(1)}/s)`,
    `symbols         ${r.symbolsReceived}/${r.symbolsNeeded || "?"} (${Math.round(r.fraction * 100)}%)`,
    `goodput         ${kb(r.goodputBytesPerSecond)}/s`,
    `decode/frame    ${r.decodeMsPerFrame !== null ? `${r.decodeMsPerFrame} ms (${r.decoder ?? "javascript"})` : "n/a (platform detector)"}`,
    `verified        ${r.verified === null ? "not yet" : r.verified ? "yes" : "NO"}`,
  ];
  if (r.device) lines.push(`device          ${r.device}`);
  return lines.join("\n");
}
