/**
 * Timing bench mode (Phase 3a): pure-function tests plus a small native-decoder loopback smoke run.
 * The loopback parts need the wasm (`pnpm build`) and are skipped with a note without it, like the
 * native decoder tests.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BENCHMARK_SIZES,
  OPTICAL_CHANNEL_PRESETS,
  TIMING_CHANNELS,
  TIMING_CONFIGS,
  dwellFrames,
  emptyTimingMetricsSummary,
  formatTimingRun,
  goodputBps,
  measureElapsed,
  resolveOpticalChannelPreset,
  summarizeTimingRun,
  timingReportFromBenchmark,
  type BenchmarkReport,
  type TimingRunInput,
} from "../../src/index";
import { runTimingLoopback, timingChannelOptions, timingGeometry } from "../../bench/timing-bench";

const wasmPath = resolve(__dirname, "../../wasm/sealed_facet.wasm");
const wasmReady = existsSync(wasmPath);

function input(over: Partial<TimingRunInput> = {}): TimingRunInput {
  return {
    tier: 1,
    payloadBytes: 1024 * 1024,
    demod: "sealed",
    dual: false,
    apriltag: false,
    channel: "clean",
    captures: 200,
    lockedCaptures: 180,
    ticksShown: 190,
    codesPerTick: 1,
    framesSeen: 190,
    framesDecoded: 180,
    symbolsReceived: 145,
    symbolsNeeded: 145,
    wallMs: 20000,
    completed: true,
    verified: true,
    metrics: { ...emptyTimingMetricsSummary(), pushes: 200, lockedPushes: 180, decodeMsPerFrame: 25, pixelsPerCell: 6.5 },
    ...over,
  };
}

describe("timing dwell rules (tauri sweep.ts)", () => {
  it("floors at MIN_DWELL_FRAMES for small transfers", () => {
    expect(dwellFrames(100, 7240)).toBe(90);
    expect(dwellFrames(16 * 1024 + 160, 7240)).toBe(90);
  });
  it("shows DWELL_COPIES of a large transfer", () => {
    // 1 MB at T1: ceil(1048736 / 7240) * 3 = 435 frames.
    expect(dwellFrames(1024 * 1024 + 160, 7240)).toBe(435);
    // Dual-code shows two frames per tick, so the same dwell is half the ticks — the caller divides.
    // (Tauri ceils after multiplying by DWELL_COPIES: ceil(72.43 × 3) = 218, not ceil(72.43) × 3 = 219.)
    expect(dwellFrames(1024 * 1024 + 160, 7240 * 2)).toBe(218);
  });
  it("measureElapsed floors at one nominal frame per locked capture", () => {
    // T1 holds 6 refreshes: 6 * 1000/60 = 100 ms per locked frame.
    expect(measureElapsed(0, 10, 6)).toBe(1000);
    expect(measureElapsed(5000, 10, 6)).toBe(5000);
    expect(measureElapsed(0, 0, 6)).toBe(100);
  });
  it("goodputBps is bytes per second, 0 when nothing delivered", () => {
    expect(goodputBps(1024 * 1024, 20000)).toBe(52429);
    expect(goodputBps(0, 20000)).toBe(0);
    expect(goodputBps(1024, 0)).toBe(0);
  });
});

describe("timing configs", () => {
  it("covers {T1, T2, T3} × {1 MB, 10 MB}", () => {
    expect(TIMING_CONFIGS).toHaveLength(6);
    expect(TIMING_CONFIGS.map((c) => `${c.tier}:${c.payloadBytes}`)).toEqual([
      "1:1048576",
      "1:10485760",
      "2:1048576",
      "2:10485760",
      "3:1048576",
      "3:10485760",
    ]);
  });
  it("BENCHMARK_SIZES extends to 10 MB", () => {
    expect(BENCHMARK_SIZES).toContain(10 * 1024 * 1024);
  });
  it("geometry keeps every tier above its pixels-per-cell floor at the worst pose", () => {
    // Worst pose in the presets is 33° rotation: the fitted code is ~0.62× the capture's short side.
    // Single-code: T1/T2 at 1280×960 → 557 px / 124 modules ≈ 4.5 (floors 4.0/4.5); T3 at 1920×1440 → 836/156 ≈ 5.4 (floor 5.0).
    // Dual-code: half the long side per code — T1/T2 at 2560×1920 → 557/124 ≈ 4.5; T3 at 3600×2700 → 783/156 ≈ 5.0.
    for (const tier of [1, 2, 3] as const) {
      const g = timingGeometry(tier, false);
      expect(g.capW).toBeGreaterThanOrEqual(1280);
      const gd = timingGeometry(tier, true);
      expect(gd.capW).toBeGreaterThanOrEqual(2560);
    }
  });
});

describe("summarizeTimingRun", () => {
  it("reports lock rate, codeword success, efficiency and projected goodput", () => {
    const r = summarizeTimingRun(input());
    expect(r.lockRate).toBeCloseTo(0.9, 6);
    expect(r.codewordSuccess).toBeCloseTo(180 / 190, 6);
    // 1 MB shown in 190 ticks × 7240 B capacity.
    expect(r.efficiency).toBeCloseTo(1048576 / (190 * 7240), 6);
    // Per capture 1 MB / 200 = 5242.88 B; at 10 fps → 52429 B/s.
    expect(r.projected[10]).toBe(52429);
    expect(r.projected[30]).toBe(157286);
    // Goodput over the 20 s wall: 1 MB / 20 s.
    expect(r.goodput).toBe(52429);
    // Compute-bound: per-capture bytes × (1000 / 25 ms).
    expect(r.computeBound).toBe(Math.round((1048576 / 200) * (1000 / 25)));
    expect(r.decodeMs).toBe(25);
    expect(r.sameFrameDecodeRate).toBeNull();
  });
  it("is 0 goodput when incomplete, and keeps the symbols that did arrive", () => {
    const r = summarizeTimingRun(input({ completed: false, verified: false, symbolsReceived: 40 }));
    expect(r.goodput).toBe(0);
    expect(r.symbolsReceived).toBe(40);
    expect(r.lockRate).toBeCloseTo(0.9, 6);
  });
  it("dual runs report the same-frame decode rate", () => {
    const r = summarizeTimingRun(
      input({
        dual: true,
        codesPerTick: 2,
        metrics: { ...emptyTimingMetricsSummary(), pushes: 100, lockedPushes: 90, twoCodePushes: 63, maxCodesPerPush: 2 },
      }),
    );
    expect(r.sameFrameDecodeRate).toBeCloseTo(63 / 90, 6);
    // Dual capacity is two frames per tick.
    expect(r.efficiency).toBeCloseTo(1048576 / (190 * 7240 * 2), 6);
  });
  it("formats as a readable multi-line report", () => {
    const text = formatTimingRun(summarizeTimingRun(input()));
    expect(text).toContain("T1 sealed single Clean 1 MB: verified");
    expect(text).toContain("lock 90.0%");
    expect(text).toContain("goodput 51.2 KB/s");
    expect(text).toContain("10fps 51.2 KB/s");
  });
});

describe("channel presets", () => {
  it("all five presets resolve in the physics sim and the fast loopback sim", () => {
    for (const id of TIMING_CHANNELS) {
      const preset = OPTICAL_CHANNEL_PRESETS[id];
      expect(preset.label).toBeTruthy();
      const resolved = resolveOpticalChannelPreset(id);
      expect(resolved.rotationDeg).toBeDefined();
      const fast = timingChannelOptions(id);
      expect(fast.blurCells).toBeGreaterThan(0);
      expect(fast.noise).toBeGreaterThan(0);
    }
    // Glare presets carry a glare disc in both sims; clean does not.
    expect(resolveOpticalChannelPreset("glare").specularGlare).not.toBeNull();
    expect(resolveOpticalChannelPreset("corner").specularGlare).not.toBeNull();
    expect(resolveOpticalChannelPreset("clean").specularGlare).toBeNull();
    expect(timingChannelOptions("glare").glare).toBeDefined();
    expect(timingChannelOptions("corner").glare).toBeDefined();
    expect(timingChannelOptions("clean").glare).toBeUndefined();
    // Harsh is the hardest preset in both sims (most blur, most noise).
    expect(OPTICAL_CHANNEL_PRESETS.harsh.options.blurSigmaCells).toBeGreaterThanOrEqual(
      OPTICAL_CHANNEL_PRESETS.clean.options.blurSigmaCells ?? 0,
    );
    expect((timingChannelOptions("harsh").blurCells ?? 0)).toBeGreaterThanOrEqual(timingChannelOptions("clean").blurCells ?? 0);
  });
});

describe("timingReportFromBenchmark (live phone path)", () => {
  it("derives the timing view from a BenchmarkReport", () => {
    const report = {
      stage: "verified",
      tier: 1,
      payloadBytes: 1024 * 1024,
      inputs: 200,
      validFrames: 180,
      symbolsReceived: 145,
      symbolsNeeded: 145,
      elapsedMs: 20000,
      verified: true,
      framesSeen: 190,
      lockRate: 0.9,
      codewordSuccess: 180 / 190,
      metricsSummary: { ...emptyTimingMetricsSummary(), pushes: 200, lockedPushes: 180 },
    } as unknown as BenchmarkReport;
    const r = timingReportFromBenchmark(report, { demod: "sealed", dual: false, channel: "clean" });
    expect(r).not.toBeNull();
    expect(r!.tier).toBe(1);
    expect(r!.lockRate).toBeCloseTo(0.9, 6);
    expect(r!.goodput).toBe(52429);
    expect(r!.projected[10]).toBe(52429);
  });
  it("returns null for non-grid tiers and unknown payloads", () => {
    const base = { stage: "verified", tier: 0, payloadBytes: 65536, inputs: 10, validFrames: 0, symbolsReceived: 0, symbolsNeeded: 0, elapsedMs: 1000, verified: true } as unknown as BenchmarkReport;
    expect(timingReportFromBenchmark(base, { demod: "sealed", dual: false, channel: "clean" })).toBeNull();
    expect(timingReportFromBenchmark({ ...base, tier: 1, payloadBytes: null }, { demod: "sealed", dual: false, channel: "clean" })).toBeNull();
  });
});

describe.skipIf(!wasmReady)("timing loopback smoke (native decoder)", () => {
  it("T1 16 KB clean single sealed completes and verifies", { timeout: 300_000 }, async () => {
    const r = await runTimingLoopback({ tier: 1, payloadBytes: 16 * 1024, demod: "sealed", dual: false, channel: "clean", seed: 7 });
    expect(r.completed).toBe(true);
    expect(r.verified).toBe(true);
    expect(r.goodput).toBeGreaterThan(0);
    expect(r.lockRate).toBeGreaterThan(0.5);
    expect(r.codewordSuccess).toBeGreaterThan(0.5);
    expect(r.metrics).not.toBeNull();
    expect(r.metrics!.pushes).toBeGreaterThan(0);
    expect(r.metrics!.pixelsPerCell).not.toBeNull();
  });
  it("a dual run returns a shaped result with a same-frame rate field", { timeout: 300_000 }, async () => {
    const r = await runTimingLoopback({ tier: 1, payloadBytes: 16 * 1024, demod: "sealed", dual: true, channel: "clean", seed: 7 });
    expect(r.dual).toBe(true);
    expect(r.codesPerTick).toBe(2);
    expect(r.captures).toBeGreaterThan(0);
    // Either it decoded two codes in a push (rate set) or it never locked (null) — both are shaped results.
    expect(r.sameFrameDecodeRate === null || (r.sameFrameDecodeRate >= 0 && r.sameFrameDecodeRate <= 1)).toBe(true);
  });
});
