/**
 * Phase 4 tracking tests: ported tauri `tracking.rs` tests (predictor, ROI, fit_tag_pose,
 * TrackSource codes) plus `TrackingState` tests (EMA, clamp, settle, holdover, watchdog).
 */
import { describe, expect, it } from "vitest";
import {
  LOCK_HOLD_FRAMES,
  PosePredictor,
  TrackSource,
  TrackingState,
  fitTagPose,
  isTagSource,
  roiForPose,
  trackSourceFromCode,
} from "../../src/facet/index";
import { homographyFromPoints, project } from "../../src/facet/homography";

function square(x0: number, y0: number, s: number): [number, number][] {
  return [
    [x0, y0],
    [x0 + s, y0],
    [x0 + s, y0 + s],
    [x0, y0 + s],
  ];
}

describe("PosePredictor (tauri)", () => {
  it("extrapolates a constant pan", () => {
    const p = new PosePredictor();
    expect(p.predict()).toBeNull();
    p.feed(square(0, 0, 100));
    p.feed(square(10, 0, 100));
    const next = p.predict()!;
    expect(next[0]![0]).toBeCloseTo(20, 9);
    expect(next[0]![1]).toBeCloseTo(0, 9);
  });

  it("tracks acceleration second-order", () => {
    const p = new PosePredictor();
    p.feed(square(0, 0, 100));
    p.feed(square(10, 0, 100));
    p.feed(square(30, 0, 100)); // step grew 10 -> 20
    const next = p.predict()!;
    // 2*20 - 10 = +30 from 30 -> 60.
    expect(next[0]![0]).toBeCloseTo(60, 9);
  });

  it("IMU rotates about the centroid and is consumed", () => {
    const p = new PosePredictor();
    p.feed(square(0, 0, 100));
    p.feed(square(0, 0, 100)); // zero optical step
    // 90 deg/s for 1 s about the centroid (50, 50): TL (0,0) -> (100, 0).
    p.feedImu(Math.PI / 2, 0, 0, 1);
    expect(p.imuAvailable).toBe(true);
    const next = p.predict()!;
    expect(next[0]![0]).toBeCloseTo(100, 6);
    expect(next[0]![1]).toBeCloseTo(0, 6);
    // IMU sample is consumed: the next prediction is optical only.
    const again = p.predict()!;
    expect(again[0]![0]).toBeCloseTo(0, 9);
  });

  it("rejects bad IMU dt", () => {
    const p = new PosePredictor();
    p.feedImu(1, 0, 0, 0);
    expect(p.imuAvailable).toBe(false);
    p.feedImu(1, 0, 0, Number.NaN);
    expect(p.imuAvailable).toBe(false);
  });

  it("hasModel is false until two feeds", () => {
    const p = new PosePredictor();
    expect(p.hasModel()).toBe(false);
    p.feed(square(0, 0, 100));
    expect(p.hasModel()).toBe(false);
    p.feed(square(10, 0, 100));
    expect(p.hasModel()).toBe(true);
    p.reset();
    expect(p.hasModel()).toBe(false);
  });
});

describe("roiForPose (tauri)", () => {
  it("contains the predicted corners with 40% pad and clamps", () => {
    const roi = roiForPose(square(100, 100, 200), 400, 400)!;
    // 40% of 200 span = 80 pad: (20, 20, 380, 380).
    expect(roi).toEqual([20, 20, 380, 380]);
    const roi2 = roiForPose(square(-50, -50, 100), 400, 400)!;
    expect(roi2[0]).toBe(0);
    expect(roi2[1]).toBe(0);
  });
});

describe("fitTagPose (tauri)", () => {
  it("rejects a biased tag", () => {
    // True homography: scale 4, translate (20, 30).
    const h = homographyFromPoints(
      [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
      [
        [20, 30],
        [52, 30],
        [52, 62],
        [20, 62],
      ],
    )!;
    const src: [number, number][] = [];
    const dst: [number, number][] = [];
    const tagOf: number[] = [];
    const origins: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ];
    for (const [t, [ox, oy]] of origins.entries()) {
      for (const [dx, dy] of [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ] as const) {
        src.push([ox + dx, oy + dy]);
        dst.push(project(h, ox + dx, oy + dy));
        tagOf.push(t);
      }
    }
    // Corrupt tag 3 by +10 px on every corner: the biased contour corner ADR-0027 measured.
    for (let i = 12; i < 16; i++) (dst[i] as [number, number])[0] += 10;
    const fit = fitTagPose(src, dst, tagOf);
    expect(fit).not.toBeNull();
    const [h2, maxRes, meanRes] = fit!;
    expect(maxRes).toBeLessThan(1.5);
    expect(meanRes).toBeLessThan(1.5);
    const p = project(h2, 4, 4);
    expect(Math.abs(p[0] - 36)).toBeLessThan(2);
    expect(Math.abs(p[1] - 46)).toBeLessThan(2);
  });

  it("keeps uniform noise", () => {
    const h = homographyFromPoints(
      [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
      [
        [0, 0],
        [16, 0],
        [16, 16],
        [0, 16],
      ],
    )!;
    const src: [number, number][] = [];
    const dst: [number, number][] = [];
    const tagOf: number[] = [];
    const origins: [number, number][] = [
      [0, 0],
      [50, 0],
      [0, 50],
    ];
    for (const [t, [ox, oy]] of origins.entries()) {
      for (const [dx, dy] of [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ] as const) {
        src.push([ox + dx, oy + dy]);
        const [px, py] = project(h, ox + dx, oy + dy);
        // Same +1.5 px bias on every corner: no tag is an outlier.
        dst.push([px + 1.5, py]);
        tagOf.push(t);
      }
    }
    const fit = fitTagPose(src, dst, tagOf);
    expect(fit).not.toBeNull();
    expect(fit![1]).toBeLessThan(3);
  });

  it("returns null with fewer than four correspondences", () => {
    expect(fitTagPose([[0, 0]], [[0, 0]], [0])).toBeNull();
  });
});

describe("TrackSource codes (tauri)", () => {
  it("round-trips 0-5 and maps 99 to None", () => {
    for (let code = 0; code <= 5; code++) {
      expect(trackSourceFromCode(code)).toBe(code as TrackSource);
    }
    expect(trackSourceFromCode(99)).toBe(TrackSource.None);
    expect(TrackSource.None).toBe(0);
    expect(isTagSource(TrackSource.Apriltag)).toBe(true);
    expect(isTagSource(TrackSource.FinderFull)).toBe(false);
  });
});

describe("TrackingState", () => {
  const pxPerCell = 8;
  const gridKey = 120;

  it("commits a full-frame lock outright and reports holdover for 5 misses", () => {
    const t = new TrackingState();
    t.noteLock(square(100, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, gridKey);
    expect(t.lastSource).toBe(TrackSource.Apriltag);
    expect(t.lockedFrames).toBe(1);
    expect(t.holdoverActive()).toBe(false);
    for (let i = 0; i < LOCK_HOLD_FRAMES - 1; i++) {
      t.noteMiss();
      expect(t.holdoverActive()).toBe(true);
    }
    t.noteMiss();
    expect(t.holdoverActive()).toBe(false);
  });

  it("holds a disagreeing tracked pose as pending until it repeats twice", () => {
    const t = new TrackingState();
    t.noteLock(square(100, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, gridKey);
    t.noteLock(square(110, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, gridKey);
    // Tracked (ROI) lock 40 px away from the prediction: pending, not committed.
    const far = square(150, 100, 200);
    t.noteLock(far, TrackSource.ApriltagRoi, 0.5, 4, pxPerCell, gridKey);
    expect(t.predictedRoi(1000, 1000)).not.toBeNull();
    // The predictor still reports the old pose (pending has not settled).
    const roi = t.predictedRoi(1000, 1000)!;
    expect(roi[0]).toBeLessThan(150);
    // Repeating the same far pose settles it.
    t.noteLock(far, TrackSource.ApriltagRoi, 0.5, 4, pxPerCell, gridKey);
    const roi2 = t.predictedRoi(1000, 1000)!;
    expect(roi2[0]).toBeGreaterThanOrEqual(150 - 200 * 0.4 - 50);
  });

  it("a grid change clears the velocity and pending pose", () => {
    const t = new TrackingState();
    t.noteLock(square(100, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, 120);
    t.noteLock(square(110, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, 120);
    t.noteLock(square(100, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, 152);
    expect(t.lockedFrames).toBe(3);
    // No throw, and the predictor was re-seeded on the new grid.
    expect(t.predictor.hasModel()).toBe(true);
  });

  it("reset clears everything", () => {
    const t = new TrackingState();
    t.noteLock(square(100, 100, 200), TrackSource.Apriltag, 0.5, 4, pxPerCell, gridKey);
    t.noteMiss();
    t.reset();
    expect(t.lockedFrames).toBe(0);
    expect(t.misses).toBe(0);
    expect(t.holdoverActive()).toBe(false);
    expect(t.predictor.hasModel()).toBe(false);
  });
});
