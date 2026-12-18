/**
 * Self-test benchmark: one device measures itself.
 *
 * The configured test matrix (every tier by default; dual-code, AprilTag v3 and LDA demod as opt-in
 * rows) runs sequentially on this device alone — no second phone, no camera. For each test the engine
 * generates the benchmark stream exactly as the Show side would, RECORDS the generated video (rendered
 * frames + timestamps) into the same byte-capped recorder the record-then-decode diagnostic uses, then
 * replays the recording through the native decoder (the phone's xcframework / the browser's WASM build
 * of the same Rust crate) via `BenchmarkMeter`, and reports performance and detection details per test.
 *
 * Honest scope: decoding clean recorded frames is a CEILING measurement — it proves the codec, the
 * native decoder and this device's compute headroom, and it catches regressions (a tier that stops
 * completing, a descriptor that stops landing, decode time creeping over the frame interval). It is
 * not a camera measurement: no optics, no tracking loss, no glare. The Timing bench filmed by two
 * phones remains the acceptance gate; this is the self-check that runs anywhere, any time.
 *
 * Channel degradation is deliberately not a dimension here: the physics channel sim
 * (`optical-channel-sim.ts`) is hardwired to the 112-cell T4/T5 geometry and the fast loopback channel
 * is test-only code, so degrading recorded grid frames would be neither cheap nor calibrated. The
 * Timing loopback bench owns the channel presets.
 *
 * T0 (QR) and T5 (learned modem) have no native decoder — QR is read by jsQR here (the platform
 * detector on a live run) and T5 by the JavaScript learned receiver — so those rows say so in the
 * report instead of pretending to be native. Grid tiers and T4 use the native decoder when the
 * platform provides one; if it does not, the run falls back to JavaScript and the report says that too.
 */
import { BenchmarkMeter, prepareBenchmarkStream, type BenchmarkReport } from "./bench";
import { composeDual } from "./dual";
import type { DemodKind } from "./demod-lda";
import type { GridFrameDecoder } from "./native";
import { FrameRecorder } from "./record-decode";
import { FEC_PARITY, TIERS, isPaletteTier, symbolSizeFor } from "./tiers";
import { TIMING_DISPLAY_RATES } from "./timing-bench";
import type { FecLevel, RgbaImage, Tier } from "./types";
import type { FacetSender } from "./sender";

/** Payload sizes the self-test offers. 10 MB is opt-in: at grid symbol sizes it needs hundreds of recorded frames. */
export const SELFTEST_PAYLOADS = [16 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024, 10 * 1024 * 1024] as const;

/**
 * Per-tier payload caps. The selected payload applies to the grid tiers; T0 and the patch/learned
 * modems carry so little per frame (840 / 48 / 64 bytes) that the same payload would need a recording
 * far past the byte cap and minutes of decode. The matrix preview shows the capped size, never hides it.
 */
export const SELFTEST_TIER_PAYLOAD_CAP: Record<Tier, number> = {
  0: 32 * 1024,
  1: Number.POSITIVE_INFINITY,
  2: Number.POSITIVE_INFINITY,
  3: Number.POSITIVE_INFINITY,
  4: 16 * 1024,
  5: 16 * 1024,
  6: 64 * 1024,
  7: Number.POSITIVE_INFINITY,
  8: Number.POSITIVE_INFINITY,
};

export interface SelfTestConfig {
  /** Tiers to run. Default: every tier. */
  tiers: Tier[];
  /** Selected payload for grid tiers (per-tier caps apply). Default 256 KB. */
  payloadBytes: number;
  /** Add dual-code rows for grid tiers (experimental, opt-in). Default false. */
  dual: boolean;
  /** Add AprilTag v3 rows for grid tiers (experimental, opt-in). Default false. */
  apriltag: boolean;
  /** Add LDA-demod rows for grid tiers (opt-in). Default false. */
  lda: boolean;
  /** FEC levels to run for grid/palette tiers (palette × FEC matrix). Default [1] (parity 48). */
  fecLevels?: FecLevel[];
  /** Payload seed base; each test derives its own. Default 7. */
  seed?: number;
}

export const DEFAULT_SELFTEST_CONFIG: SelfTestConfig = {
  tiers: [0, 1, 2, 3, 4, 5, 6, 7, 8],
  payloadBytes: 256 * 1024,
  dual: false,
  apriltag: false,
  lda: false,
  fecLevels: [1],
  seed: 7,
};

/** One row of the matrix: a tier at an effective payload, with its option dimensions resolved. */
export interface SelfTestCase {
  id: string;
  label: string;
  tier: Tier;
  /** Effective payload after the per-tier cap. */
  payloadBytes: number;
  /** The selected payload this was capped from, when the cap bit. */
  cappedFrom: number | null;
  dual: boolean;
  apriltag: boolean;
  demod: DemodKind;
  fecLevel: FecLevel;
}

const TIER_LABEL: Record<Tier, string> = {
  0: "T0 QR",
  1: "T1 grid",
  2: "T2 grid",
  3: "T3 grid",
  4: "T4 patch",
  5: "T5 learned",
  6: "Mono",
  7: "Quad",
  8: "Octal",
};

function caseLabel(tier: Tier, payloadBytes: number, dual: boolean, apriltag: boolean, demod: DemodKind, fecLevel: FecLevel): string {
  const kb = payloadBytes >= 1024 * 1024 ? `${(payloadBytes / (1024 * 1024)).toFixed(payloadBytes % (1024 * 1024) === 0 ? 0 : 1)} MB` : `${Math.round(payloadBytes / 1024)} KB`;
  const grid = tier === 1 || tier === 2 || tier === 3 || isPaletteTier(tier);
  const opts = [grid ? `FEC-${fecLevel} (parity ${FEC_PARITY[fecLevel]})` : null, dual ? "dual-code" : null, apriltag ? "AprilTag v3 (experimental)" : null, demod === "lda" ? "LDA demod" : null].filter(Boolean);
  return `${TIER_LABEL[tier]} · ${kb}${opts.length ? ` · ${opts.join(" · ")}` : ""}`;
}

/**
 * Expands the config into the test rows that will run, in run order: one base row per enabled tier
 * (sealed demod, single code, v2 — the shipping defaults), then the opt-in rows the user asked for.
 * Opt-ins add rows; they do not cross-multiply (dual+LDA+AprilTag all on is 6 + 3 + 3 + 3 rows, not 48).
 */
export function expandSelfTestMatrix(config: SelfTestConfig): SelfTestCase[] {
  const tiers = [...new Set(config.tiers)].sort((a, b) => a - b);
  const rows: SelfTestCase[] = [];
  const fecLevels = [...new Set(config.fecLevels?.length ? config.fecLevels : [1 as FecLevel])].sort((a, b) => a - b);
  const push = (tier: Tier, dual: boolean, apriltag: boolean, demod: DemodKind, fecLevel: FecLevel = 1) => {
    const cap = SELFTEST_TIER_PAYLOAD_CAP[tier];
    const payloadBytes = Math.min(config.payloadBytes, cap);
    rows.push({
      id: `t${tier}-fec${fecLevel}${dual ? "-dual" : ""}${apriltag ? "-apriltag" : ""}${demod === "lda" ? "-lda" : ""}`,
      label: caseLabel(tier, payloadBytes, dual, apriltag, demod, fecLevel),
      tier,
      payloadBytes,
      cappedFrom: payloadBytes < config.payloadBytes ? config.payloadBytes : null,
      dual,
      apriltag,
      demod,
      fecLevel,
    });
  };
  for (const tier of tiers) {
    const grid = tier === 1 || tier === 2 || tier === 3 || isPaletteTier(tier);
    if (grid) for (const fec of fecLevels) push(tier, false, false, "sealed", fec);
    else push(tier, false, false, "sealed");
  }
  const gridTiers = tiers.filter((t) => t === 1 || t === 2 || t === 3 || isPaletteTier(t));
  if (config.dual) for (const tier of gridTiers) push(tier, true, false, "sealed");
  // AprilTag is codec v3; palette tiers are v4-only, so no AprilTag rows for them.
  if (config.apriltag) for (const tier of gridTiers.filter((t) => t <= 3)) push(tier, false, true, "sealed");
  if (config.lda) for (const tier of gridTiers) push(tier, false, false, "lda");
  return rows;
}

/**
 * How long Show holds one matrix row before the blank that lets Film split rows.
 * Preamble plus the payload at that tier's data rate, clamped so a large payload
 * cannot hold the screen for minutes and a small one still has time to lock.
 */
export function matrixRowDwellMs(c: Pick<SelfTestCase, "tier" | "payloadBytes" | "fecLevel" | "dual">): number {
  const symbolSize = symbolSizeFor(c.tier, c.fecLevel);
  const perFrame = selfTestSymbolsPerFrame(c);
  const symbols = Math.ceil((c.payloadBytes + 1024) / Math.max(1, symbolSize));
  const dataFrames = Math.ceil(symbols / perFrame);
  const ms = ((6 + dataFrames * 1.3) / TIERS[c.tier].dataFps) * 1000;
  return Math.round(Math.min(20_000, Math.max(6_000, ms)));
}

/**
 * Blank Show inserts between matrix rows. Longer than a stall plus two gap
 * confirmations, so Film can close the previous row and arm the next one
 * before the following protocol appears.
 */
export const MATRIX_ROW_GAP_MS = 2200;

/** No new valid frame for this long, after at least one, counts as the stream stopping. */
export const MATRIX_FILM_STALL_MS = 800;

/** Quiet that long confirms a blank (or that a finished stream is still the old picture). */
export const MATRIX_FILM_GAP_MS = 500;

export interface MatrixFilmState {
  phase: "row" | "holding" | "await-blank" | "armed";
  seen: number;
  changedAt: number;
  gapSince: number | null;
}

export function initialMatrixFilmState(now: number): MatrixFilmState {
  return { phase: "row", seen: 0, changedAt: now, gapSince: null };
}

/** What Film should do with the meter. `commit` saves the open row and starts a fresh meter. */
export type MatrixFilmAction = "keep" | "hold" | "commit" | "rearm" | "arm" | "begin";

/**
 * Splits one continuous filming session into one result per protocol while Show
 * plays the matrix. A finished row, or a stall, is held until it stays quiet, so
 * a brief dropout does not close the row. The meter is replaced only once that
 * quiet is real; frames that are still the old picture re-arm instead of
 * starting the next row.
 */
export function stepMatrixFilm(
  state: MatrixFilmState,
  report: { validFrames: number; stage: string },
  now: number,
): { action: MatrixFilmAction; state: MatrixFilmState } {
  const finished = report.stage === "verified" || report.stage === "failed";
  if (state.phase === "row") {
    if (report.validFrames !== state.seen) {
      return { action: "keep", state: { phase: "row", seen: report.validFrames, changedAt: now, gapSince: null } };
    }
    const stalled = report.validFrames > 0 && now - state.changedAt >= MATRIX_FILM_STALL_MS;
    if (finished || stalled) {
      return { action: "hold", state: { phase: "holding", seen: report.validFrames, changedAt: state.changedAt, gapSince: now } };
    }
    return { action: "keep", state };
  }
  if (state.phase === "holding") {
    if (!finished && report.validFrames > state.seen) {
      return { action: "keep", state: { phase: "row", seen: report.validFrames, changedAt: now, gapSince: null } };
    }
    if (state.gapSince !== null && now - state.gapSince >= MATRIX_FILM_GAP_MS) {
      return { action: "commit", state: { phase: "await-blank", seen: 0, changedAt: now, gapSince: now } };
    }
    return { action: "keep", state };
  }
  if (state.phase === "await-blank") {
    if (report.validFrames > 0) {
      return { action: "rearm", state: { phase: "await-blank", seen: 0, changedAt: now, gapSince: now } };
    }
    if (state.gapSince !== null && now - state.gapSince >= MATRIX_FILM_GAP_MS) {
      return { action: "arm", state: { phase: "armed", seen: 0, changedAt: now, gapSince: null } };
    }
    return { action: "keep", state };
  }
  if (report.validFrames > 0) {
    return { action: "begin", state: { phase: "row", seen: report.validFrames, changedAt: now, gapSince: null } };
  }
  return { action: "keep", state };
}

/** Data symbols one recorded frame carries: dual pairs and patch fields pack more than one. */
export function selfTestSymbolsPerFrame(c: Pick<SelfTestCase, "tier" | "dual">): number {
  if (c.tier === 4 || c.tier === 5) return 15; // 16 patches, one slot is the descriptor
  return c.dual ? 2 : 1;
}

/** Render sizes tried, largest first, when fitting a recording into the byte cap. */
const RENDER_CANDIDATES: Record<Tier, readonly number[]> = {
  0: [768, 640, 576, 512],
  1: [896, 768, 640, 512],
  2: [896, 768, 640, 512],
  3: [1024, 896, 768, 640],
  4: [720, 640, 560, 480],
  5: [720, 640, 560, 480],
  6: [896, 768, 640, 512],
  7: [1024, 896, 768, 640],
  8: [1024, 896, 768, 640],
};
/** Dual-code render size is per code; the composed frame is two codes wide. */
const DUAL_RENDER_CANDIDATES: readonly number[] = [650, 576, 512];

export interface SelfTestRecordingPlan {
  /** Frames to record (ticks; a dual tick is one composed image). */
  frames: number;
  /** Render size per code, px. */
  renderPx: number;
  /** Bytes one recorded frame occupies. */
  frameBytes: number;
  /** Total recording size at this plan. Never exceeds the cap. */
  totalBytes: number;
  /** Estimated symbols the payload needs (envelope overhead included). */
  estimatedSymbols: number;
}

/**
 * Plans one test's recording against the byte cap: enough frames for the preamble (3 calibration +
 * 3 descriptor), the payload's symbols with 1.5× fountain headroom, and a floor for lock statistics —
 * at the largest render size that fits. If nothing fits at full headroom, headroom shrinks toward the
 * minimum viable (1.15×) before the test is given up as unrecordable at this cap; the caller reports
 * that as a skip with the numbers, never a bare failure.
 */
export function planSelfTestRecording(c: SelfTestCase, capBytes: number): SelfTestRecordingPlan | { skipReason: string } {
  const symbolSize = symbolSizeFor(c.tier, c.fecLevel);
  const perFrame = selfTestSymbolsPerFrame(c);
  const estimatedSymbols = Math.ceil((c.payloadBytes + 1024) / symbolSize);
  const dataFrames = Math.ceil(estimatedSymbols / perFrame);
  const minFrames = c.tier === 0 ? 40 : c.tier === 4 || c.tier === 5 ? 32 : 40;
  const candidates = c.dual ? DUAL_RENDER_CANDIDATES : RENDER_CANDIDATES[c.tier];
  const frameBytesFor = (px: number) => (c.dual ? (2 * px + 8) * px * 4 : px * px * 4);

  for (const factor of [1.5, 1.3, 1.15]) {
    const frames = Math.max(minFrames, 6 + Math.ceil(dataFrames * factor));
    for (const px of candidates) {
      const frameBytes = frameBytesFor(px);
      if (frames * frameBytes <= capBytes) {
        return { frames, renderPx: px, frameBytes, totalBytes: frames * frameBytes, estimatedSymbols };
      }
    }
  }
  const smallest = candidates[candidates.length - 1] as number;
  const minViableFrames = Math.max(minFrames, 6 + Math.ceil(dataFrames * 1.15));
  const needed = minViableFrames * frameBytesFor(smallest);
  return {
    skipReason:
      `recording does not fit the ${(capBytes / (1024 * 1024)).toFixed(0)} MB cap: ${c.label} needs ~${minViableFrames} frames ` +
      `(${(needed / (1024 * 1024)).toFixed(0)} MB at the smallest render size). Reduce the payload or run it on the phone (300 MB cap).`,
  };
}

/** How one test ended. `passed` means completed AND verified byte for byte. */
export type SelfTestOutcome = "passed" | "failed" | "skipped" | "cancelled";

/** One test's full result: config, recording, detection, decode performance, verification. */
export interface SelfTestResult {
  id: string;
  label: string;
  tier: Tier;
  payloadBytes: number;
  cappedFrom: number | null;
  dual: boolean;
  apriltag: boolean;
  demod: DemodKind;
  fecLevel: FecLevel;
  outcome: SelfTestOutcome;
  /** Why it failed / was skipped / was cancelled. Null when passed. Never a bare "failed". */
  failureReason: string | null;
  /** Which decoder actually decoded the recording. */
  decoder: "native" | "javascript" | "native+js-fallback" | null;
  /** Why that decoder (e.g. "native decoder unavailable on this build"). */
  decoderNote: string | null;
  // Recording
  framesRecorded: number;
  renderPx: number | null;
  recordingBytes: number;
  recordCapBytes: number;
  /** Frames the recorder evicted (safety net; the plan sizes recordings to fit, so this should be 0). */
  recordingEvicted: number;
  recordMs: number;
  // Decode replay
  /** Recorded frames actually fed to the decoder (replay stops at completion). */
  framesDecoded: number;
  /** Frames the native decoder returned at least one frame from (null when no native decoder ran). */
  nativeHitFrames: number | null;
  /** Total frames the native decoder returned across the replay (null when none ran). */
  nativeFramesReturned: number | null;
  /** 1-based index of the first decoded frame after which the descriptor was known. */
  descriptorFrame: number | null;
  validFrames: number;
  /** Fraction of decoded frames that yielded at least one valid Sealed frame. */
  validFrameRate: number;
  /** Fraction of pushes that held a lock (grid metric; falls back to validFrameRate off-grid). */
  lockRate: number | null;
  /** Dual only: fraction of locked pushes that decoded both codes in the same frame. */
  sameFrameDecodeRate: number | null;
  framesSeen: number | null;
  /** Fraction of seen Sealed frames whose RS codewords all decoded. */
  codewordSuccess: number | null;
  symbolsReceived: number;
  symbolsNeeded: number;
  fraction: number;
  completed: boolean;
  verified: boolean | null;
  // Detection details (Phase 0 instrumentation; null where the path never measures them)
  cornerErrorPx: number | null;
  /** Track-source tally over decoded frames: 0 sealed anchor, 1 AprilTag full, 2 AprilTag ROI, 5 holdover. */
  trackSources: Record<string, number> | null;
  crcFailedTiles: number | null;
  maxZeroTileStreak: number | null;
  pixelsPerCell: number | null;
  // Performance
  /** Native decoder push time per frame, ms (null when no native decoder ran). */
  nativeDecodeMsMean: number | null;
  nativeDecodeMsP95: number | null;
  /** Whole meter push time per frame, ms (native + assembly + any JS fallback). */
  pushMsMean: number | null;
  pushMsP95: number | null;
  /** Mean stage times from the JS receiver's instrumentation (null on the native path). */
  stageMs: { detect: number | null; sample: number | null; rsDecode: number | null; raptorQ: number | null } | null;
  decodeWallMs: number;
  /** Payload / decode wall time — goodput if decode were the only limit. 0 unless verified. */
  goodputComputeBound: number;
  /** Payload / simulated display time at the tier's frame rate. 0 unless verified. */
  goodputAtTierFps: number;
  /** Projected goodput at each display rate, from frames-to-complete. */
  projectedGoodput: Record<number, number>;
  /** Payload bytes / displayed symbol capacity used. */
  efficiency: number;
  /** The meter's own stage + verdict, for cross-checking. */
  meterStage: string | null;
  meterVerdict: string | null;
}

export interface SelfTestSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  cancelled: number;
  /** Sum of payloads verified byte for byte. */
  verifiedBytes: number;
  /** Best compute-bound goodput per tier among passed tests, B/s. */
  bestGoodputByTier: Partial<Record<Tier, number>>;
}

export interface SelfTestReport {
  kind: "sealed-selftest";
  version: 1;
  startedAt: string;
  durationMs: number;
  device: string | null;
  config: SelfTestConfig;
  /** Whether a native decoder was available to the run at all. */
  nativeAvailable: boolean;
  tests: SelfTestResult[];
  summary: SelfTestSummary;
  /** The honest-scope line, carried in every export. */
  note: string;
}

export const SELFTEST_NOTE =
  "On this device, decoding clean recorded frames measures the codec and this device's compute. It is not a camera measurement. Score the test, with another device playing the codes, is the camera measurement.";

export interface SelfTestProgress {
  testIndex: number;
  totalTests: number;
  test: SelfTestCase;
  phase: "recording" | "decoding" | "done";
  framesRecorded: number;
  framesPlanned: number;
  recordingBytes: number;
  capBytes: number;
  framesDecoded: number;
  symbolsReceived: number;
  symbolsNeeded: number;
  /** Latest generated frame, during recording — the video being generated, for preview. */
  preview?: RgbaImage;
  /** Set when phase is "done". */
  result?: SelfTestResult;
}

export interface SelfTestRunOptions {
  /**
   * Fresh native decoder per test (grid tiers + T4), or null when this build/browser has none.
   * Called once per test that can use it and disposed after; a fresh decoder per test keeps LDA
   * learning and tracker state from leaking between rows.
   */
  makeNative?: () => GridFrameDecoder | null;
  /** Recording byte cap per test (300 MB native / 120 MB web — see record-decode.ts). */
  recordCapBytes: number;
  onProgress?: (p: SelfTestProgress) => void;
  /** Polled per frame; return true to stop the run (current test + the rest report as cancelled). */
  isCancelled?: () => boolean;
  device?: string;
  /** Yield to the event loop so progress UI paints. Defaults to a macrotask; tests may pass a no-op. */
  yieldControl?: () => Promise<void>;
}

function mean(xs: readonly number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function p95(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

function round1(n: number | null): number | null {
  return n === null ? null : Math.round(n * 10) / 10;
}

/** Wraps the injected native decoder to time every push and count what it returns. */
class TimingDecoder implements GridFrameDecoder {
  readonly pushMs: number[] = [];
  readonly returnedPerPush: number[] = [];
  constructor(private readonly inner: GridFrameDecoder) {}
  push(image: RgbaImage): Uint8Array[] {
    const t0 = performance.now();
    const out = this.inner.push(image);
    this.pushMs.push(performance.now() - t0);
    this.returnedPerPush.push(out.length);
    return out;
  }
  pushRaw(data: Uint8Array, width: number, height: number, stride: number, format: Parameters<GridFrameDecoder["pushRaw"]>[4]): Uint8Array[] {
    const t0 = performance.now();
    const out = this.inner.pushRaw(data, width, height, stride, format);
    this.pushMs.push(performance.now() - t0);
    this.returnedPerPush.push(out.length);
    return out;
  }
  get pixelsPerCell(): number {
    return this.inner.pixelsPerCell;
  }
  setDemod(kind: DemodKind): void {
    this.inner.setDemod?.(kind);
  }
  setApriltag(enabled: boolean): void {
    this.inner.setApriltag?.(enabled);
  }
  setFec(level: FecLevel): void {
    this.inner.setFec?.(level);
  }
  dispose(): void {
    this.inner.dispose();
  }
}

function emptyResult(c: SelfTestCase, capBytes: number): SelfTestResult {
  return {
    id: c.id,
    label: c.label,
    tier: c.tier,
    payloadBytes: c.payloadBytes,
    cappedFrom: c.cappedFrom,
    dual: c.dual,
    apriltag: c.apriltag,
    demod: c.demod,
    fecLevel: c.fecLevel,
    outcome: "failed",
    failureReason: null,
    decoder: null,
    decoderNote: null,
    framesRecorded: 0,
    renderPx: null,
    recordingBytes: 0,
    recordCapBytes: capBytes,
    recordingEvicted: 0,
    recordMs: 0,
    framesDecoded: 0,
    nativeHitFrames: null,
    nativeFramesReturned: null,
    descriptorFrame: null,
    validFrames: 0,
    validFrameRate: 0,
    lockRate: null,
    sameFrameDecodeRate: null,
    framesSeen: null,
    codewordSuccess: null,
    symbolsReceived: 0,
    symbolsNeeded: 0,
    fraction: 0,
    completed: false,
    verified: null,
    cornerErrorPx: null,
    trackSources: null,
    crcFailedTiles: null,
    maxZeroTileStreak: null,
    pixelsPerCell: null,
    nativeDecodeMsMean: null,
    nativeDecodeMsP95: null,
    pushMsMean: null,
    pushMsP95: null,
    stageMs: null,
    decodeWallMs: 0,
    goodputComputeBound: 0,
    goodputAtTierFps: 0,
    projectedGoodput: {},
    efficiency: 0,
    meterStage: null,
    meterVerdict: null,
  };
}

/**
 * Runs the configured matrix sequentially: record each test's generated video, decode the recording
 * with the native decoder, collect the report. One test's recording is freed before the next starts,
 * so memory stays bounded by the per-test cap regardless of matrix size.
 */
export async function runSelfTest(config: SelfTestConfig, opts: SelfTestRunOptions): Promise<SelfTestReport> {
  const startedAt = new Date();
  const t0 = performance.now();
  const cases = expandSelfTestMatrix(config);
  const seedBase = (config.seed ?? 7) >>> 0;
  const results: SelfTestResult[] = [];
  let nativeAvailable = false;
  let cancelled = false;

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i] as SelfTestCase;
    if (cancelled || opts.isCancelled?.()) {
      cancelled = true;
      const r = emptyResult(c, opts.recordCapBytes);
      r.outcome = "cancelled";
      r.failureReason = "cancelled before this test started";
      results.push(r);
      opts.onProgress?.({
        testIndex: i, totalTests: cases.length, test: c, phase: "done",
        framesRecorded: 0, framesPlanned: 0, recordingBytes: 0, capBytes: opts.recordCapBytes,
        framesDecoded: 0, symbolsReceived: 0, symbolsNeeded: 0, result: r,
      });
      continue;
    }
    const { result, usedNative } = await runOneTest(c, seedBase + i * 7919, opts, i, cases.length);
    if (usedNative) nativeAvailable = true;
    if (result.outcome === "cancelled") cancelled = true;
    results.push(result);
  }

  return {
    kind: "sealed-selftest",
    version: 1,
    startedAt: startedAt.toISOString(),
    durationMs: Math.round(performance.now() - t0),
    device: opts.device ?? null,
    config: { ...config, tiers: [...config.tiers] },
    nativeAvailable,
    tests: results,
    summary: summarizeSelfTest(results),
    note: SELFTEST_NOTE,
  };
}

export function summarizeSelfTest(tests: readonly SelfTestResult[]): SelfTestSummary {
  const best: Partial<Record<Tier, number>> = {};
  for (const t of tests) {
    if (t.outcome === "passed" && t.goodputComputeBound > (best[t.tier] ?? 0)) best[t.tier] = t.goodputComputeBound;
  }
  return {
    total: tests.length,
    passed: tests.filter((t) => t.outcome === "passed").length,
    failed: tests.filter((t) => t.outcome === "failed").length,
    skipped: tests.filter((t) => t.outcome === "skipped").length,
    cancelled: tests.filter((t) => t.outcome === "cancelled").length,
    verifiedBytes: tests.filter((t) => t.outcome === "passed").reduce((a, t) => a + t.payloadBytes, 0),
    bestGoodputByTier: best,
  };
}

async function runOneTest(
  c: SelfTestCase,
  seed: number,
  opts: SelfTestRunOptions,
  testIndex: number,
  totalTests: number,
): Promise<{ result: SelfTestResult; usedNative: boolean }> {
  const capBytes = opts.recordCapBytes;
  const r = emptyResult(c, capBytes);
  const yieldControl = opts.yieldControl ?? (() => new Promise<void>((res) => setTimeout(res, 0)));
  const progress = (phase: SelfTestProgress["phase"], extra: Partial<SelfTestProgress> = {}) =>
    opts.onProgress?.({
      testIndex, totalTests, test: c, phase,
      framesRecorded: r.framesRecorded, framesPlanned: plan && "frames" in plan ? plan.frames : 0,
      recordingBytes: r.recordingBytes, capBytes,
      framesDecoded: r.framesDecoded, symbolsReceived: r.symbolsReceived, symbolsNeeded: r.symbolsNeeded,
      ...extra,
    });

  const plan = planSelfTestRecording(c, capBytes);
  if ("skipReason" in plan) {
    r.outcome = "skipped";
    r.failureReason = plan.skipReason;
    progress("done", { result: r });
    return { result: r, usedNative: false };
  }
  r.renderPx = plan.renderPx;

  // ---- Record the generated video -------------------------------------------------------------
  const recorder = new FrameRecorder(capBytes);
  const recordT0 = performance.now();
  try {
    const { sender } = await prepareBenchmarkStream({
      size: c.payloadBytes,
      tier: c.tier,
      seed,
      ...(c.apriltag ? { apriltag: true } : {}),
      fecLevel: c.fecLevel,
    });
    const tickMs = (TIERS[c.tier].holdRefreshes60 * 1000) / 60;
    for (let i = 0; i < plan.frames; i++) {
      if (opts.isCancelled?.()) {
        r.outcome = "cancelled";
        r.failureReason = `cancelled while recording (frame ${i} of ${plan.frames})`;
        r.recordMs = Math.round(performance.now() - recordT0);
        progress("done", { result: r });
        return { result: r, usedNative: false };
      }
      let image: RgbaImage;
      if (c.dual) {
        const [a, b] = (sender as FacetSender).nextDual();
        image = composeDual(sender.render(a, plan.renderPx), sender.render(b, plan.renderPx), "x");
      } else {
        image = sender.render(sender.next(), plan.renderPx);
      }
      recorder.record({
        data: image.data, width: image.width, height: image.height,
        stride: image.width * 4, format: "rgba", at: i * tickMs,
      });
      r.framesRecorded = i + 1;
      r.recordingBytes = recorder.stats().bytesUsed;
      progress("recording", { preview: image });
      await yieldControl();
    }
  } catch (e) {
    r.outcome = "failed";
    r.failureReason = `could not generate the test stream: ${e instanceof Error ? e.message : String(e)}`;
    progress("done", { result: r });
    return { result: r, usedNative: false };
  }
  r.recordMs = Math.round(performance.now() - recordT0);
  r.recordingEvicted = recorder.stats().evicted;

  // ---- Decode the recording with the native decoder -------------------------------------------
  // Simulated display clock, one tick per recorded frame at the tier's hold — the meter's elapsed
  // and goodput then read as display pacing, while decode wall time is measured separately.
  const tickMs = (TIERS[c.tier].holdRefreshes60 * 1000) / 60;
  let simMs = 1000;
  const meter = new BenchmarkMeter({ now: () => simMs, demod: c.demod, apriltag: c.apriltag, fecLevel: c.fecLevel });

  // Native covers grid tiers + T4. T0 QR and T5 learned have no native decoder; say so.
  const nativeEligible = (c.tier >= 1 && c.tier <= 4) || isPaletteTier(c.tier);
  let timing: TimingDecoder | null = null;
  if (nativeEligible) {
    const inner = opts.makeNative?.() ?? null;
    if (inner) {
      timing = new TimingDecoder(inner);
      meter.useNative(timing);
      meter.setDemod(c.demod);
      meter.setApriltag(c.apriltag);
      meter.setFecLevel(c.fecLevel);
    } else {
      r.decoderNote = "native decoder unavailable on this build/browser — decoded in JavaScript";
    }
  } else if (c.tier === 0) {
    r.decoderNote = "QR has no native grid decoder — decoded by jsQR (a live run uses the platform detector)";
  } else {
    r.decoderNote = "T5 learned modem has no native decoder — decoded by the JavaScript learned receiver";
  }

  const frames = recorder.frames();
  const pushMs: number[] = [];
  const trackSources: Record<string, number> = {};
  let pushesWithValid = 0;
  let prevValid = 0;
  const decodeT0 = performance.now();
  try {
    for (let i = 0; i < frames.length; i++) {
      if (opts.isCancelled?.()) {
        r.outcome = "cancelled";
        r.failureReason = `cancelled while decoding (frame ${i} of ${frames.length})`;
        break;
      }
      const f = frames[i] as (typeof frames)[number];
      simMs = 1000 + f.at;
      const p0 = performance.now();
      meter.pushImage({ data: f.data, width: f.width, height: f.height });
      pushMs.push(performance.now() - p0);
      r.framesDecoded = i + 1;
      const rep = meter.report();
      r.symbolsReceived = rep.symbolsReceived;
      r.symbolsNeeded = rep.symbolsNeeded;
      if (r.descriptorFrame === null && rep.symbolsNeeded > 0) r.descriptorFrame = i + 1;
      if (rep.validFrames > prevValid) pushesWithValid++;
      prevValid = rep.validFrames;
      const ts = rep.metrics?.trackSource;
      if (ts !== null && ts !== undefined) trackSources[String(ts)] = (trackSources[String(ts)] ?? 0) + 1;
      progress("decoding");
      if (meter.complete) break;
      await yieldControl();
    }
    await meter.finished();
  } finally {
    timing?.dispose();
  }
  r.decodeWallMs = Math.round(performance.now() - decodeT0);

  // ---- Fold the meter report + per-frame stats into the result --------------------------------
  const rep: BenchmarkReport = meter.report();
  const summary = meter.metricsSummary();
  r.validFrames = rep.validFrames;
  r.validFrameRate = r.framesDecoded > 0 ? pushesWithValid / r.framesDecoded : 0;
  r.lockRate = rep.lockRate ?? ((c.tier >= 1 && c.tier <= 3) || isPaletteTier(c.tier) ? null : r.validFrameRate);
  r.sameFrameDecodeRate =
    c.dual && summary && summary.lockedPushes > 0 ? summary.twoCodePushes / summary.lockedPushes : null;
  r.framesSeen = rep.framesSeen ?? null;
  r.codewordSuccess = rep.codewordSuccess ?? null;
  r.symbolsReceived = rep.symbolsReceived;
  r.symbolsNeeded = rep.symbolsNeeded;
  r.fraction = rep.fraction;
  r.completed = rep.stage === "complete" || rep.stage === "verified" || rep.stage === "failed";
  r.verified = rep.verified;
  r.meterStage = rep.stage;
  r.meterVerdict = rep.verdict;
  // Phase 0 detection instrumentation is a grid-receiver concept; off-grid rows report null, not zeros.
  const gridTier = (c.tier >= 1 && c.tier <= 3) || isPaletteTier(c.tier);
  r.cornerErrorPx = gridTier ? round1(summary?.cornerErrorPx ?? null) : null;
  r.trackSources = gridTier && Object.keys(trackSources).length ? trackSources : null;
  r.crcFailedTiles = gridTier && summary ? summary.crcFailedTiles : null;
  r.maxZeroTileStreak = gridTier && summary ? summary.maxZeroTileStreak : null;
  r.pixelsPerCell = gridTier ? round1(summary?.pixelsPerCell ?? null) : null;
  r.stageMs = gridTier && summary
    ? { detect: round1(summary.detectMs), sample: round1(summary.sampleMs), rsDecode: round1(summary.rsDecodeMs), raptorQ: round1(summary.raptorQMs) }
    : null;
  r.pushMsMean = round1(mean(pushMs));
  r.pushMsP95 = round1(p95(pushMs));
  if (timing) {
    r.nativeDecodeMsMean = round1(mean(timing.pushMs));
    r.nativeDecodeMsP95 = round1(p95(timing.pushMs));
    r.nativeHitFrames = timing.returnedPerPush.filter((n) => n > 0).length;
    r.nativeFramesReturned = timing.returnedPerPush.reduce((a, b) => a + b, 0);
    // The JS fallback contributed if the meter accepted more frames than the native decoder returned.
    r.decoder = rep.validFrames > r.nativeFramesReturned ? "native+js-fallback" : "native";
    if (r.decoder === "native+js-fallback") {
      r.decoderNote = `native decoder returned ${r.nativeFramesReturned} frames; the JavaScript fallback supplied the rest`;
    }
  } else {
    r.decoder = "javascript";
  }

  const perFrame = selfTestSymbolsPerFrame(c);
  const symbolSize = symbolSizeFor(c.tier, c.fecLevel);
  r.efficiency = r.framesDecoded > 0 ? c.payloadBytes / (r.framesDecoded * symbolSize * perFrame) : 0;
  if (r.verified === true) {
    r.goodputComputeBound = r.decodeWallMs > 0 ? Math.round((c.payloadBytes * 1000) / r.decodeWallMs) : 0;
    const displaySecs = (r.framesDecoded * tickMs) / 1000;
    r.goodputAtTierFps = displaySecs > 0 ? Math.round(c.payloadBytes / displaySecs) : 0;
    const perPush = r.framesDecoded > 0 ? c.payloadBytes / r.framesDecoded : 0;
    for (const fps of TIMING_DISPLAY_RATES) r.projectedGoodput[fps] = Math.round(perPush * fps);
  }

  if (r.outcome !== "cancelled") {
    if (r.verified === true) {
      r.outcome = "passed";
      r.failureReason = null;
    } else if (r.completed) {
      r.outcome = "failed";
      r.failureReason = `completed but did not verify byte for byte: ${rep.error ?? "payload differs"}`;
    } else if (rep.stage === "no-sealed-frames") {
      r.outcome = "failed";
      r.failureReason =
        `decoder never read a Sealed frame from ${r.framesDecoded} recorded frames ` +
        `(native hits ${r.nativeHitFrames ?? "n/a"}, lock rate ${r.lockRate !== null ? `${Math.round(r.lockRate * 100)}%` : "n/a"}) — detection failed on clean frames`;
    } else {
      r.outcome = "failed";
      r.failureReason =
        `incomplete: ${r.symbolsReceived}/${r.symbolsNeeded || "?"} symbols after ${r.framesDecoded} frames` +
        (r.descriptorFrame === null ? "; the descriptor never landed" : `; descriptor landed at frame ${r.descriptorFrame}`) +
        `; valid-frame rate ${Math.round(r.validFrameRate * 100)}%`;
    }
  }

  progress("done", { result: r });
  return { result: r, usedNative: timing !== null };
}

/** Plain-text report for copying into an issue or a chat. The JSON export is the full record. */
export function formatSelfTestReport(report: SelfTestReport): string {
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB/s`;
  const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(0)}%`);
  const s = report.summary;
  const lines = [
    `Sealed self-test benchmark — ${s.passed}/${s.total} passed${s.failed ? `, ${s.failed} failed` : ""}${s.skipped ? `, ${s.skipped} skipped` : ""}${s.cancelled ? `, ${s.cancelled} cancelled` : ""}`,
    `${report.startedAt}${report.device ? ` · ${report.device}` : ""} · native decoder ${report.nativeAvailable ? "available" : "UNAVAILABLE (JavaScript fallback)"} · ${(report.durationMs / 1000).toFixed(1)} s`,
    report.note,
    "",
  ];
  for (const t of report.tests) {
    lines.push(`${t.outcome === "passed" ? "PASS" : t.outcome.toUpperCase()} ${t.label}${t.cappedFrom ? ` (capped from ${Math.round(t.cappedFrom / 1024)} KB)` : ""} — ${t.decoder ?? "no decoder"}`);
    if (t.failureReason) lines.push(`  ${t.failureReason}`);
    if (t.framesRecorded > 0) {
      lines.push(
        `  recorded ${t.framesRecorded} frames @ ${t.renderPx}px (${(t.recordingBytes / (1024 * 1024)).toFixed(1)} MB / ${(t.recordCapBytes / (1024 * 1024)).toFixed(0)} MB cap) in ${(t.recordMs / 1000).toFixed(1)} s · decoded ${t.framesDecoded} frames in ${(t.decodeWallMs / 1000).toFixed(1)} s`,
      );
      lines.push(
        `  lock ${pct(t.lockRate)} · valid frames ${pct(t.validFrameRate)} (${t.validFrames}) · codewords ${pct(t.codewordSuccess)} · descriptor frame ${t.descriptorFrame ?? "never"} · symbols ${t.symbolsReceived}/${t.symbolsNeeded || "?"}`,
      );
      lines.push(
        `  decode/frame native ${t.nativeDecodeMsMean !== null ? `${t.nativeDecodeMsMean} ms (p95 ${t.nativeDecodeMsP95})` : "n/a"} · push ${t.pushMsMean ?? "n/a"} ms (p95 ${t.pushMsP95 ?? "n/a"})` +
          `${t.cornerErrorPx !== null ? ` · corner err ${t.cornerErrorPx} px` : ""}${t.pixelsPerCell !== null ? ` · ${t.pixelsPerCell} px/cell` : ""}` +
          `${t.crcFailedTiles !== null ? ` · crc-failed ${t.crcFailedTiles}` : ""}${t.maxZeroTileStreak !== null ? ` · zero-tile streak ${t.maxZeroTileStreak}` : ""}`,
      );
      if (t.outcome === "passed") {
        lines.push(
          `  goodput compute-bound ${kb(t.goodputComputeBound)} · at tier rate ${kb(t.goodputAtTierFps)} · efficiency ${pct(t.efficiency)}${t.sameFrameDecodeRate !== null ? ` · same-frame ${pct(t.sameFrameDecodeRate)}` : ""}`,
        );
      }
    }
  }
  return lines.join("\n");
}
