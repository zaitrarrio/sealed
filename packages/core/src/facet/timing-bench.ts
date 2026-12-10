/**
 * Timing bench mode (Phase 3a of the sealed-tauri transmission port).
 *
 * The acceptance gate for Phases 1, 2 and 4: fixed full-transfer configs — grid tiers T1–T3 at 1 MB and
 * 10 MB — timed end to end, per channel preset, so a run yields a goodput number per tier instead of a
 * per-technique ranking. Adapted from tauri's `bench.ts` + `sweep.ts` (Timing configs Quad 144/176/208 +
 * Octal 304 FEC2 at 1/10 MB, MIN_DWELL_FRAMES = 90, DWELL_COPIES = 3); sealed's tiers are its own
 * (T1 120-cell/4-colour, T2 120-cell/8-colour, T3 152-cell/8-colour — see `tiers.ts`), so the configs and
 * the per-frame capacities differ and nothing about tauri's grids is copied.
 *
 * Simulation only until a real phone runs it: the numbers below come from the loopback bench
 * (`bench/timing-bench.ts`) or a live two-phone run, and the report says which. A simulated goodput is a
 * rehearsal of the acceptance gate, not the gate itself.
 */
import type { BenchmarkReport, TimingMetricsSummary } from "./bench";
import { TIERS, type GridTier } from "./tiers";
import type { DemodKind, LdaMode } from "./demod-lda";

/** Grid tiers the Timing bench covers (T0 QR and T4/T5 modems have their own benches). */
export const TIMING_TIERS = [1, 2, 3] as const;
export type TimingTier = (typeof TIMING_TIERS)[number];

/** Payloads the Timing bench covers; 10 MB is the large-transfer case. */
export const TIMING_PAYLOADS = [1024 * 1024, 10 * 1024 * 1024] as const;

/** Display frame rates the projected goodput is reported at (tauri DISPLAY_RATES). */
export const TIMING_DISPLAY_RATES = [10, 15, 20, 30] as const;

/** Channel presets, shared with the physics sim (`optical-channel-sim.ts`) and the loopback runner. */
export const TIMING_CHANNELS = ["clean", "posed", "glare", "corner", "harsh"] as const;
export type TimingChannelId = (typeof TIMING_CHANNELS)[number];

export const TIMING_CHANNEL_LABELS: Record<TimingChannelId, string> = {
  clean: "Clean",
  posed: "Rotated + tilted",
  glare: "Glare",
  corner: "Glare on a corner",
  harsh: "Harsh",
};

/** One Timing config: a grid tier at a payload size. Six configs in total. */
export interface TimingConfig {
  tier: TimingTier;
  payloadBytes: number;
}

export const TIMING_CONFIGS: readonly TimingConfig[] = TIMING_TIERS.flatMap((tier) =>
  TIMING_PAYLOADS.map((payloadBytes) => ({ tier, payloadBytes })),
);

/** How many full copies of the file the sender keeps on screen (tauri DWELL_COPIES). */
export const DWELL_COPIES = 3;

/**
 * Floor on distinct frames shown per configuration (~1.5 s at 60 Hz before hold). Dense grids finish the
 * payload in a few frames; without this the camera never re-locks after a config switch (tauri
 * MIN_DWELL_FRAMES).
 */
export const MIN_DWELL_FRAMES = 90;

/** Distinct frames to broadcast so a lossy link can still finish one copy (tauri `dwellFrames`). */
export function dwellFrames(transferLen: number, perFrame: number): number {
  if (perFrame <= 0) return MIN_DWELL_FRAMES;
  return Math.max(MIN_DWELL_FRAMES, Math.ceil((transferLen / perFrame) * DWELL_COPIES));
}

/**
 * Wall-clock time from the first capture, floored at one nominal display frame per locked capture so a file
 * that finishes in a single frame does not report an infinite rate (tauri `measureElapsed`). `hold` is the
 * tier's display refreshes per frame at 60 Hz.
 */
export function measureElapsed(wallMs: number, lockedFrames: number, hold: number): number {
  const nominal = (Math.max(lockedFrames, 1) * hold * 1000) / 60;
  return Math.max(0, wallMs, nominal);
}

/** Goodput in bytes per second for `bytes` delivered in `elapsedMs` (tauri `goodputBps`). */
export function goodputBps(bytes: number, elapsedMs: number): number {
  if (bytes <= 0 || elapsedMs <= 0) return 0;
  return Math.round((bytes * 1000) / elapsedMs);
}

/**
 * Phase 0 receive-path metrics aggregated over a run (accumulated by `BenchmarkMeter`; see `bench.ts`).
 * Every field is a mean over the grid pushes that produced a measurement, except the totals and the max —
 * never a single last-frame sample, and never a guessed number. Defined in `bench.ts` (the accumulator
 * lives there); re-exported here for Timing callers.
 */
export type { TimingMetricsSummary } from "./bench";

export function emptyTimingMetricsSummary(): TimingMetricsSummary {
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
  };
}

/** Raw counters for one Timing run; `summarizeTimingRun` turns them into the report. */
export interface TimingRunInput {
  tier: TimingTier;
  payloadBytes: number;
  demod: DemodKind;
  ldaMode?: LdaMode;
  /** True when the sender showed two codes side by side (Phase 2). */
  dual: boolean;
  /** True when the sender painted v3 AprilTag corners and the receiver ran the tag tracker (Phase 4). */
  apriltag: boolean;
  channel: TimingChannelId;
  /** Camera frames fed to the meter. */
  captures: number;
  /** Captures where the receiver held a sealed anchor lock. */
  lockedCaptures: number;
  /** Display ticks shown (one tick = one frame, or one dual pair). */
  ticksShown: number;
  /** Frames per tick: 1 single, 2 dual. */
  codesPerTick: number;
  framesSeen: number;
  framesDecoded: number;
  symbolsReceived: number;
  symbolsNeeded: number;
  /** Simulated (loopback) or real (phone) wall time, floored by `measureElapsed` before passing in. */
  wallMs: number;
  completed: boolean;
  verified: boolean;
  metrics: TimingMetricsSummary | null;
}

/** One Timing run, as the gate reads it (tauri `BenchResult`, adapted to sealed's tiers and metrics). */
export interface TimingRunResult extends TimingRunInput {
  /** Fraction of captures that held a lock. */
  lockRate: number;
  /** Fraction of seen Sealed frames whose RS codewords all decoded (sealed's analog of tauri's tile success). */
  codewordSuccess: number;
  /** Fraction of displayed capacity that became file bytes. */
  efficiency: number;
  /** Goodput if the display shows `fps` distinct frames per second. */
  projected: Record<number, number>;
  /** Goodput if decode were the only limit (one capture per frame). */
  computeBound: number;
  /** Delivered goodput over the run's wall time (0 when incomplete). */
  goodput: number;
  /** Mean decode time per frame, ms, from the Phase 0 metrics (null when unmeasured). */
  decodeMs: number | null;
  /** Same-frame decode rate for dual runs: pushes decoding two codes / locked pushes (null when single). */
  sameFrameDecodeRate: number | null;
}

/** Pure summary: no I/O, so the phone path and the loopback runner share it (and tests pin it). */
export function summarizeTimingRun(input: TimingRunInput): TimingRunResult {
  const spec = TIERS[input.tier];
  const symbolSize = spec.symbolSize;
  const perFrame = input.completed && input.captures > 0 ? input.payloadBytes / input.captures : 0;
  const projected: Record<number, number> = {};
  for (const fps of TIMING_DISPLAY_RATES) projected[fps] = Math.round(perFrame * fps);
  const decodeMs = input.metrics?.decodeMsPerFrame ?? null;
  const capacityShown = input.ticksShown * symbolSize * input.codesPerTick;
  return {
    ...input,
    lockRate: input.captures > 0 ? input.lockedCaptures / input.captures : 0,
    codewordSuccess: input.framesSeen > 0 ? input.framesDecoded / input.framesSeen : 0,
    efficiency: capacityShown > 0 ? input.payloadBytes / capacityShown : 0,
    projected,
    computeBound: decodeMs !== null && decodeMs > 0 ? Math.round(perFrame * (1000 / decodeMs)) : 0,
    goodput: input.completed && input.verified ? goodputBps(input.payloadBytes, input.wallMs) : 0,
    decodeMs,
    sameFrameDecodeRate:
      input.dual && input.metrics && input.metrics.lockedPushes > 0
        ? input.metrics.twoCodePushes / input.metrics.lockedPushes
        : null,
  };
}

/** One line per run, for the console and the copied report. */
export function formatTimingRun(r: TimingRunResult): string {
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB/s`;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const proj = TIMING_DISPLAY_RATES.map((fps) => `${fps}fps ${kb(r.projected[fps] ?? 0)}`).join(" · ");
  const m = r.metrics;
  const stages =
    m && (m.detectMs !== null || m.sampleMs !== null || m.rsDecodeMs !== null || m.raptorQMs !== null)
      ? `stages detect ${m.detectMs?.toFixed(1) ?? "–"}/sample ${m.sampleMs?.toFixed(1) ?? "–"}/rs ${m.rsDecodeMs?.toFixed(1) ?? "–"}/rq ${m.raptorQMs?.toFixed(1) ?? "–"} ms`
      : "stages n/a";
  return [
    `T${r.tier} ${r.demod}${r.ldaMode && r.demod === "lda" ? `/${r.ldaMode}` : ""} ${r.dual ? "dual" : "single"}${r.apriltag ? " apriltag-v3" : ""} ${TIMING_CHANNEL_LABELS[r.channel]} ${(r.payloadBytes / (1024 * 1024)).toFixed(0)} MB: ` +
      `${r.completed ? (r.verified ? "verified" : "complete, UNVERIFIED") : `INCOMPLETE ${r.symbolsReceived}/${r.symbolsNeeded} symbols`}`,
    `  lock ${pct(r.lockRate)} · codewords ${pct(r.codewordSuccess)} · efficiency ${pct(r.efficiency)} · wall ${(r.wallMs / 1000).toFixed(1)} s · goodput ${kb(r.goodput)}`,
    `  projected ${proj} · compute-bound ${kb(r.computeBound)}`,
    `  captures ${r.captures} · ticks ${r.ticksShown} · frames ${r.framesDecoded}/${r.framesSeen}${r.sameFrameDecodeRate !== null ? ` · same-frame ${pct(r.sameFrameDecodeRate)}` : ""}`,
    `  ${stages}${m && m.cornerErrorPx !== null ? ` · cornerErr ${m.cornerErrorPx.toFixed(2)} px` : ""}${m ? ` · crcFailed ${m.crcFailedTiles} · zeroTileStreak ${m.maxZeroTileStreak} · px/cell ${m.pixelsPerCell?.toFixed(2) ?? "–"}` : ""}`,
  ].join("\n");
}

/**
 * Timing view of a live phone run, from the filming phone's `BenchmarkReport` (which carries the meter's
 * aggregated Phase 0 metrics, lock rate and codeword success). The showing phone's tick count is unknown to
 * the filming phone, so efficiency uses captures as the frame count — the loopback runner's efficiency (ticks
 * shown) is the exact one; this is the live approximation, and the report says so.
 */
export function timingReportFromBenchmark(
  report: BenchmarkReport,
  opts: { demod: DemodKind; ldaMode?: LdaMode; dual: boolean; channel: TimingChannelId; apriltag?: boolean },
): TimingRunResult | null {
  const tier = report.tier;
  if (tier !== 1 && tier !== 2 && tier !== 3) return null;
  if (report.payloadBytes === null) return null;
  const spec = TIERS[tier];
  const captures = report.inputs;
  const lockRate = report.lockRate ?? 0;
  const wallMs = measureElapsed(report.elapsedMs, Math.round(lockRate * captures), spec.holdRefreshes60);
  return summarizeTimingRun({
    tier,
    payloadBytes: report.payloadBytes,
    demod: opts.demod,
    ldaMode: opts.ldaMode,
    dual: opts.dual,
    apriltag: opts.apriltag === true,
    channel: opts.channel,
    captures,
    lockedCaptures: Math.round(lockRate * captures),
    ticksShown: captures,
    codesPerTick: opts.dual ? 2 : 1,
    framesSeen: report.framesSeen ?? 0,
    framesDecoded: report.validFrames,
    symbolsReceived: report.symbolsReceived,
    symbolsNeeded: report.symbolsNeeded,
    wallMs,
    completed: report.stage === "complete" || report.stage === "verified",
    verified: report.verified === true,
    metrics: report.metricsSummary ?? null,
  });
}

/** Plain-text timing view for copying into an issue or a chat. */
export function formatTimingReport(r: TimingRunResult): string {
  return formatTimingRun(r);
}
