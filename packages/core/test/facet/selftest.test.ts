/**
 * Self-test benchmark: matrix expansion (all tiers by default, experimental options as opt-in rows),
 * recording-plan fitting against the byte cap, report aggregation, and end-to-end loopback runs —
 * record the generated video, decode the recording, verify byte for byte. The native-decoder run is
 * skipped with a note when `wasm/sealed_facet.wasm` is absent, like the other native tests.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SELFTEST_CONFIG,
  RECORD_CAP_BYTES_NATIVE,
  RECORD_CAP_BYTES_WEB,
  MATRIX_FILM_GAP_MS,
  MATRIX_FILM_STALL_MS,
  expandSelfTestMatrix,
  formatSelfTestReport,
  initialMatrixFilmState,
  loadNativeDecoder,
  matrixRowDwellMs,
  planSelfTestRecording,
  runSelfTest,
  stepMatrixFilm,
  summarizeSelfTest,
  type SelfTestCase,
  type SelfTestResult,
} from "../../src/index";

const wasmPath = resolve(__dirname, "../../wasm/sealed_facet.wasm");
const noYield = () => Promise.resolve();

describe("expandSelfTestMatrix", () => {
  it("defaults to every tier incl. Mono/Quad/Octal, sealed demod, single code, FEC-1", () => {
    const rows = expandSelfTestMatrix(DEFAULT_SELFTEST_CONFIG);
    expect(rows.map((r) => r.tier)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows.every((r) => !r.dual && !r.apriltag && r.demod === "sealed" && r.fecLevel === 1)).toBe(true);
    expect(rows.find((r) => r.tier === 7)?.label).toContain("Quad");
    expect(rows.find((r) => r.tier === 7)?.label).toContain("FEC-1 (parity 48)");
  });

  it("expands palette × FEC combos when fecLevels are selected", () => {
    const rows = expandSelfTestMatrix({ ...DEFAULT_SELFTEST_CONFIG, tiers: [6, 7, 8], fecLevels: [0, 1, 2] });
    expect(rows).toHaveLength(9);
    expect(rows.filter((r) => r.tier === 7).map((r) => r.fecLevel)).toEqual([0, 1, 2]);
  });

  it("caps T0/T4/T5 payloads and says so; grid tiers take the selected payload", () => {
    const rows = expandSelfTestMatrix(DEFAULT_SELFTEST_CONFIG);
    const byTier = new Map(rows.map((r) => [r.tier, r]));
    expect(byTier.get(0)?.payloadBytes).toBe(32 * 1024);
    expect(byTier.get(0)?.cappedFrom).toBe(256 * 1024);
    expect(byTier.get(4)?.payloadBytes).toBe(16 * 1024);
    expect(byTier.get(5)?.payloadBytes).toBe(16 * 1024);
    expect(byTier.get(1)?.payloadBytes).toBe(256 * 1024);
    expect(byTier.get(1)?.cappedFrom).toBeNull();
    expect(byTier.get(3)?.label).toContain("256 KB");
  });

  it("opt-ins add labelled rows for grid tiers only, without cross-multiplying", () => {
    const rows = expandSelfTestMatrix({ ...DEFAULT_SELFTEST_CONFIG, dual: true, apriltag: true, lda: true });
    expect(rows).toHaveLength(9 + 6 + 3 + 6);
    expect(rows.filter((r) => r.dual).map((r) => r.tier)).toEqual([1, 2, 3, 6, 7, 8]);
    expect(rows.filter((r) => r.apriltag).map((r) => r.tier)).toEqual([1, 2, 3]);
    expect(rows.filter((r) => r.apriltag).every((r) => r.label.includes("experimental"))).toBe(true);
    expect(rows.filter((r) => r.demod === "lda")).toHaveLength(6);
    expect(rows.some((r) => r.dual && r.apriltag)).toBe(false);
  });

  it("respects a tier subset and deduplicates", () => {
    const rows = expandSelfTestMatrix({ ...DEFAULT_SELFTEST_CONFIG, tiers: [3, 1, 1], dual: true });
    expect(rows.map((r) => r.id)).toEqual(["t1-fec1", "t3-fec1", "t1-fec1-dual", "t3-fec1-dual"]);
  });
});

describe("planSelfTestRecording", () => {
  const t1 = expandSelfTestMatrix(DEFAULT_SELFTEST_CONFIG).find((r) => r.tier === 1) as SelfTestCase;

  it("fits the web cap by shrinking the render size, never exceeding it", () => {
    const plan = planSelfTestRecording(t1, RECORD_CAP_BYTES_WEB);
    expect("frames" in plan).toBe(true);
    if ("frames" in plan) {
      expect(plan.totalBytes).toBeLessThanOrEqual(RECORD_CAP_BYTES_WEB);
      expect(plan.frames).toBeGreaterThan(40);
    }
  });

  it("uses a larger render at the native cap", () => {
    const web = planSelfTestRecording(t1, RECORD_CAP_BYTES_WEB);
    const native = planSelfTestRecording(t1, RECORD_CAP_BYTES_NATIVE);
    if ("frames" in web && "frames" in native) expect(native.renderPx).toBeGreaterThan(web.renderPx);
  });

  it("skips with the numbers when nothing fits", () => {
    const plan = planSelfTestRecording({ ...t1, payloadBytes: 10 * 1024 * 1024 }, RECORD_CAP_BYTES_WEB);
    expect("skipReason" in plan).toBe(true);
    if ("skipReason" in plan) expect(plan.skipReason).toContain("does not fit");
  });

  it("dual frames are two codes wide", () => {
    const dual = { ...t1, dual: true };
    const plan = planSelfTestRecording(dual, RECORD_CAP_BYTES_NATIVE);
    if ("frames" in plan) expect(plan.frameBytes).toBe((2 * plan.renderPx + 8) * plan.renderPx * 4);
  });
});

describe("matrix playback", () => {
  it("holds each row long enough to lock and short enough to finish a sweep", () => {
    for (const row of expandSelfTestMatrix(DEFAULT_SELFTEST_CONFIG)) {
      const dwell = matrixRowDwellMs(row);
      expect(dwell).toBeGreaterThanOrEqual(6000);
      expect(dwell).toBeLessThanOrEqual(20_000);
    }
  });

  it("closes a finished row only after the blank, and ignores a brief dropout", () => {
    let state = initialMatrixFilmState(0);
    state = stepMatrixFilm(state, { validFrames: 4, stage: "receiving" }, 100).state;
    const dropout = stepMatrixFilm(state, { validFrames: 4, stage: "receiving" }, 100 + MATRIX_FILM_STALL_MS);
    expect(dropout.action).toBe("hold");
    const resumed = stepMatrixFilm(dropout.state, { validFrames: 5, stage: "receiving" }, 100 + MATRIX_FILM_STALL_MS + 50);
    expect(resumed.action).toBe("keep");
    expect(resumed.state.phase).toBe("row");

    const held = stepMatrixFilm(resumed.state, { validFrames: 5, stage: "verified" }, 2000);
    expect(held.action).toBe("hold");
    const committed = stepMatrixFilm(held.state, { validFrames: 8, stage: "verified" }, 2000 + MATRIX_FILM_GAP_MS);
    expect(committed.action).toBe("commit");
    expect(committed.state.phase).toBe("await-blank");
    const stillOld = stepMatrixFilm(committed.state, { validFrames: 1, stage: "receiving" }, 2600);
    expect(stillOld.action).toBe("rearm");
    const quiet = stepMatrixFilm(stillOld.state, { validFrames: 0, stage: "no-sealed-frames" }, 2600 + MATRIX_FILM_GAP_MS);
    expect(quiet.action).toBe("arm");
    const next = stepMatrixFilm(quiet.state, { validFrames: 1, stage: "receiving" }, 4000);
    expect(next.action).toBe("begin");
    expect(next.state.phase).toBe("row");
  });
});

describe("summarizeSelfTest + formatSelfTestReport", () => {
  it("counts outcomes and tracks best goodput per tier", () => {
    const base = expandSelfTestMatrix(DEFAULT_SELFTEST_CONFIG);
    const mk = (tier: 1 | 2, outcome: SelfTestResult["outcome"], goodput: number): SelfTestResult =>
      ({
        ...base[0],
        tier,
        outcome,
        payloadBytes: 1024,
        goodputComputeBound: goodput,
        framesRecorded: 0,
        failureReason: outcome === "passed" ? null : "because",
      }) as unknown as SelfTestResult;
    const summary = summarizeSelfTest([mk(1, "passed", 100), mk(1, "passed", 250), mk(2, "failed", 0), mk(2, "skipped", 0)]);
    expect(summary).toMatchObject({ total: 4, passed: 2, failed: 1, skipped: 1, verifiedBytes: 2048 });
    expect(summary.bestGoodputByTier[1]).toBe(250);
  });
});

describe("runSelfTest loopback", () => {
  it("records and decodes a T4 test end to end (JavaScript path, no native decoder)", async () => {
    const report = await runSelfTest(
      { ...DEFAULT_SELFTEST_CONFIG, tiers: [4], payloadBytes: 16 * 1024 },
      { recordCapBytes: RECORD_CAP_BYTES_WEB, yieldControl: noYield, device: "vitest" },
    );
    expect(report.summary.passed).toBe(1);
    const t = report.tests[0] as SelfTestResult;
    expect(t.verified).toBe(true);
    expect(t.decoder).toBe("javascript");
    expect(t.decoderNote).toContain("native decoder unavailable");
    expect(t.framesRecorded).toBeGreaterThan(0);
    expect(t.recordingBytes).toBeLessThanOrEqual(RECORD_CAP_BYTES_WEB);
    expect(t.recordingEvicted).toBe(0);
    expect(t.descriptorFrame).not.toBeNull();
    expect(t.goodputComputeBound).toBeGreaterThan(0);
    expect(formatSelfTestReport(report)).toContain("PASS T4 patch");
  });

  it("reports cancelled tests without running them", async () => {
    const report = await runSelfTest(DEFAULT_SELFTEST_CONFIG, {
      recordCapBytes: RECORD_CAP_BYTES_WEB,
      yieldControl: noYield,
      isCancelled: () => true,
    });
    expect(report.summary.cancelled).toBe(9);
    expect(report.tests.every((t) => t.failureReason?.includes("cancelled"))).toBe(true);
  });

  it("skips a test whose recording cannot fit the cap, with the reason", async () => {
    const report = await runSelfTest(
      { ...DEFAULT_SELFTEST_CONFIG, tiers: [1], payloadBytes: 10 * 1024 * 1024 },
      { recordCapBytes: RECORD_CAP_BYTES_WEB, yieldControl: noYield },
    );
    expect(report.summary.skipped).toBe(1);
    expect(report.tests[0]?.failureReason).toContain("does not fit");
  });

  it.skipIf(!existsSync(wasmPath))("decodes a T1 recording with the native WASM decoder", async () => {
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const report = await runSelfTest(
      { ...DEFAULT_SELFTEST_CONFIG, tiers: [1], payloadBytes: 64 * 1024 },
      {
        recordCapBytes: RECORD_CAP_BYTES_WEB,
        yieldControl: noYield,
        makeNative: () => factory.create([1, 2, 3, 4]),
      },
    );
    expect(report.nativeAvailable).toBe(true);
    const t = report.tests[0] as SelfTestResult;
    expect(t.outcome).toBe("passed");
    expect(t.decoder).toBe("native");
    expect(t.nativeDecodeMsMean).not.toBeNull();
    expect(t.nativeHitFrames).toBeGreaterThan(0);
    expect(t.lockRate).toBe(1);
    expect(t.descriptorFrame).toBe(4);
    expect(t.symbolsReceived).toBe(t.symbolsNeeded);
  });
});
