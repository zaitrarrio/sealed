/**
 * Tracking: AprilTag-first acquisition, pose prediction, fallback chain (Phase 4 experiment) — port of
 * sealed-tauri's `crates/sealed-core/src/tracking.rs` plus the settle/velocity layer of its `session.rs`.
 *
 * This module is the single place that knows *how* a pose was acquired and *how good* it is, so the
 * receiver can report it (backchannel `tags.cornerErrorPx`, HUD tracking mode) instead of the detectors
 * each deciding in isolation.
 *
 * Acquisition order (the fallback chain), cheapest first:
 *   1. AprilTag on a predicted-pose ROI — one tag detection, tags filtered by centre, never a second
 *      full-frame pass.
 *   2. AprilTag on the full frame (same tag list as step 1).
 *   3. Finder track — the sealed anchor detector's own corner sets (reported as `Sealed`, track 0).
 *   4. Finder full search (same path, same report).
 *   5. Predicted pose holdover — report the motion-model prediction for up to `LOCK_HOLD_FRAMES`
 *      frames, decoding nothing.
 *
 * Every step is gated by the same header RS + CRC and codeword RS checks as before, so a bad prediction can
 * only miss, never lock.
 *
 * Pose prediction is a per-corner second-order model (the same shape as the session's settle prediction):
 * `2*step - prev_step`, so rotation and scale are predicted, not just translation. Device motion is an
 * *optional* input through `PosePredictor.feedImu`: gyro (rad/s about the camera axis) rotates the predicted
 * corners about their centroid, accel (px/s^2 in image coordinates) translates them. Native sensors are NOT
 * wired yet — the IMU input is absent and the predictor runs on optical flow alone. `feedImu` is the seam
 * the native boundary (or a `DeviceMotionEvent` feed) will call when it exists; until then `imuAvailable`
 * is false and prediction is purely optical.
 *
 * Velocity damping (session.rs `note_pose`): the per-corner step is clamped to 1.5x the recent median step
 * magnitude (floored at one module, so motion onset from rest is not clamped to zero) and smoothed with an
 * EMA of 0.7 on the new step, so a re-acquire snap cannot poison the next prediction. The damped velocity
 * also expands the predicted ROI, the way tauri's `apriltag_roi` does.
 *
 * Settle (session.rs `SETTLE_FRAMES` = 2): a tracked (ROI) pose that disagrees with the motion-model
 * prediction by more than 1.5 modules is not committed at once — it is held as pending and only committed
 * once it repeats on the next frame, while the prediction keeps being reported. A fresh full-frame lock is
 * trusted outright. This layer exists only to clip the rare single-frame outlier (a tracked pose that
 * passed the gates yet sits 5-12 px off truth); inside the tolerance the measured pose commits directly,
 * because filtering accurate poses would only add lag.
 *
 * Zero-tile watchdog (session.rs `ZERO_TILE_LIMIT` = 3): consecutive frames that decoded zero tiles drop
 * the tracked pose for re-acquisition.
 *
 * Multi-tag pose averaging: `fitTagPose` fits one homography over every tag corner of a code (least
 * squares) and rejects the worst tag when its corners disagree with the rest (a biased contour corner,
 * ~8 px under blur, must not drag the fit).
 */
import { homographyFromPoints, project, type Homography } from "./homography";
import type { TagDetection } from "./apriltag";
import type { Roi } from "./apriltag";

export type Pt = readonly [number, number];

/** Where a reported pose came from. Codes are stable across the JS/native boundary (`ReceiveMetrics.trackSource`); `None` means no pose at all. */
export const TrackSource = {
  None: 0,
  /** AprilTag lock from the full-frame tag list. */
  Apriltag: 1,
  /** AprilTag lock from tags inside the predicted-pose ROI. */
  ApriltagRoi: 2,
  /** Finder track: last pose nudged onto local dark mass (tauri-only; sealed reports finder locks as 0). */
  FinderTrack: 3,
  /** Finder full search (tauri-only; sealed reports finder locks as 0). */
  FinderFull: 4,
  /** Predicted pose holdover: no measurement this frame. */
  Predicted: 5,
} as const;
export type TrackSource = (typeof TrackSource)[keyof typeof TrackSource];

export function trackSourceFromCode(code: number): TrackSource {
  switch (code) {
    case 1:
      return TrackSource.Apriltag;
    case 2:
      return TrackSource.ApriltagRoi;
    case 3:
      return TrackSource.FinderTrack;
    case 4:
      return TrackSource.FinderFull;
    case 5:
      return TrackSource.Predicted;
    default:
      return TrackSource.None;
  }
}

export function isTagSource(s: TrackSource): boolean {
  return s === TrackSource.Apriltag || s === TrackSource.ApriltagRoi;
}

/** Frames a holdover pose is reported for before the lock is dropped (tauri `LOCK_HOLD_FRAMES`). */
export const LOCK_HOLD_FRAMES = 5;
/** Consecutive zero-tile frames before the tracked pose is dropped (tauri `ZERO_TILE_LIMIT`). */
export const ZERO_TILE_LIMIT = 3;
/** EMA weight on the new (clamped) step (tauri `VELOCITY_EMA`). */
export const VELOCITY_EMA = 0.7;
/** A new step may not exceed this multiple of the recent median step magnitude (tauri `VELOCITY_CLAMP`). */
export const VELOCITY_CLAMP = 1.5;
/** Raw one-frame steps kept for the velocity damper (tauri `VELOCITY_HISTORY`). */
export const VELOCITY_HISTORY = 4;
/** Frames a tracked pose that disagrees with the motion model must repeat before it is committed (tauri `SETTLE_FRAMES`). */
export const SETTLE_FRAMES = 2;
/** A tracked pose further than this (modules) from the prediction is held as pending (tauri `SETTLE_TOL_MODULES`). */
export const SETTLE_TOL_MODULES = 1.5;

/**
 * Per-corner second-order motion model, with an optional IMU term.
 *
 * `feed` is called with each committed lock's corners (in frame order); `predict` extrapolates the next
 * corners. `feedImu` stores one frame's gyro/accel sample, applied by the next `predict` and then cleared,
 * so a stale sensor sample can never steer a later frame.
 */
export class PosePredictor {
  private last: [number, number][] | null = null;
  private step: [number, number][] | null = null;
  private prevStep: [number, number][] | null = null;
  /** Last IMU sample: (gyro_z rad/s, accel_x px/s^2, accel_y px/s^2, dt s). */
  private imu: [number, number, number, number] | null = null;
  /** True once an IMU sample has ever been fed (sensor path live). */
  imuAvailable = false;

  feed(corners: readonly (readonly [number, number])[]): void {
    if (this.last) {
      const last = this.last;
      const step: [number, number][] = [0, 1, 2, 3].map((i) => {
        const c = corners[i] as readonly [number, number];
        const l = last[i] as [number, number];
        return [c[0] - l[0], c[1] - l[1]] as [number, number];
      });
      this.prevStep = this.step;
      this.step = step;
    }
    this.last = corners.map(([x, y]) => [x, y] as [number, number]);
  }

  /**
   * One IMU sample for the next prediction. `gyroZ` is rad/s about the camera axis (positive = clockwise
   * on screen, y-down); `accel` is px/s^2 in image coordinates; `dtS` is the sample interval. The caller
   * converts device units: native ARKit / ARCore rotation-rate and user-acceleration, or a
   * `DeviceMotionEvent` (`rotationRate.alpha` in deg/s -> rad/s, `accelerationIncludingGravity` minus
   * gravity, scaled by the current px/module). Signature only — NOT wired to any sensor in this port.
   */
  feedImu(gyroZRadS: number, accelX: number, accelY: number, dtS: number): void {
    if (!Number.isFinite(dtS) || dtS <= 0 || dtS > 1) return;
    this.imu = [gyroZRadS, accelX, accelY, dtS];
    this.imuAvailable = true;
  }

  /** Predicted corners for the next frame, or null with no motion model yet. Second-order extrapolation first, then the IMU term. */
  predict(): [number, number][] | null {
    const out = this.peek();
    if (!out) return null;
    if (this.imu) {
      const [gyro, ax, ay, dt] = this.imu;
      this.imu = null;
      // Rotate about the centroid by gyro*dt; translate by 0.5*a*dt^2 (the optical step already carries velocity).
      const cx = out.reduce((s, p) => s + p[0], 0) / 4;
      const cy = out.reduce((s, p) => s + p[1], 0) / 4;
      const ang = gyro * dt;
      const [c, s] = [Math.cos(ang), Math.sin(ang)];
      const [tx, ty] = [0.5 * ax * dt * dt, 0.5 * ay * dt * dt];
      for (const p of out) {
        const dx = p[0] - cx;
        const dy = p[1] - cy;
        p[0] = cx + dx * c - dy * s + tx;
        p[1] = cy + dx * s + dy * c + ty;
      }
    }
    return out;
  }

  /** Predicted corners without consuming the IMU sample. */
  peek(): [number, number][] | null {
    const last = this.last;
    const step = this.step;
    if (!last || !step) return null;
    return [0, 1, 2, 3].map((i) => {
      const s = step[i] as [number, number];
      const l = last[i] as [number, number];
      const prev = this.prevStep ? (this.prevStep[i] as [number, number]) : null;
      const [sx, sy] = prev ? [2 * s[0] - prev[0], 2 * s[1] - prev[1]] : [s[0], s[1]];
      return [l[0] + sx, l[1] + sy] as [number, number];
    });
  }

  hasModel(): boolean {
    return this.step !== null;
  }

  reset(): void {
    this.last = null;
    this.step = null;
    this.prevStep = null;
    this.imu = null;
    this.imuAvailable = false;
  }
}

/**
 * ROI around predicted corners: bounding box expanded by 40% of its span (same pad as the old last-lock
 * ROI), clamped to the frame. Null with no prediction.
 */
export function roiForPose(corners: readonly (readonly [number, number])[], w: number, h: number): Roi | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = 0;
  let y1 = 0;
  for (const p of corners) {
    x0 = Math.min(x0, p[0]);
    y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]);
    y1 = Math.max(y1, p[1]);
  }
  const span = Math.max(x1 - x0, y1 - y0, 1);
  const pad = span * 0.4;
  return [
    Math.max(x0 - pad, 0),
    Math.max(y0 - pad, 0),
    Math.min(x1 + pad, w),
    Math.min(y1 + pad, h),
  ];
}

/**
 * Tags whose centre falls inside `roi` (cheap filter on an already detected tag list — this is what makes
 * the ROI pass free, where the old code re-ran the whole contour detector for the ROI and again for the
 * full frame).
 */
export function tagsInRoi(tags: readonly TagDetection[], roi: Roi | null): TagDetection[] {
  if (!roi) return [...tags];
  const [x0, y0, x1, y1] = roi;
  return tags.filter((t) => t.centre[0] >= x0 && t.centre[0] <= x1 && t.centre[1] >= y0 && t.centre[1] <= y1);
}

/**
 * Fit one homography over every tag corner of a code, rejecting the worst tag when its corners disagree
 * with the rest.
 *
 * `src`/`dst` are module->pixel correspondences (4 per tag, in tag order); `tagOf[i]` is which tag
 * correspondence `i` belongs to. Returns `(homography, maxResidualPx, meanResidualPx)`, where the residuals
 * are the fit's own corner errors — the tag corner error the backchannel reports. Null with fewer than 4
 * correspondences or a degenerate fit.
 *
 * Outlier rule: with >= 3 tags, if the worst tag's max residual is over 3 px *and* over twice the median
 * tag residual, drop that tag and refit (needs >= 2 tags left). A biased contour corner (~8 px under blur)
 * is exactly this case; a uniformly noisy frame has all tags bad together and no tag is dropped.
 */
export function fitTagPose(
  src: readonly (readonly [number, number])[],
  dst: readonly (readonly [number, number])[],
  tagOf: readonly number[],
): [Homography, number, number] | null {
  if (src.length < 4 || src.length !== dst.length || src.length !== tagOf.length) return null;
  const fit = (
    s: readonly (readonly [number, number])[],
    d: readonly (readonly [number, number])[],
  ): [Homography, number[]] | null => {
    const h = homographyFromPoints(s, d);
    if (!h) return null;
    const res = s.map(([x, y], i) => {
      const [u, v] = project(h, x, y);
      const [bx, by] = d[i] as readonly [number, number];
      return Math.hypot(u - bx, v - by);
    });
    return [h, res];
  };
  const first = fit(src, dst);
  if (!first) return null;
  let [h, res] = first;
  const nTags = Math.max(...tagOf) + 1;
  if (nTags >= 3) {
    // Per-tag worst residual.
    const perTag: number[] = new Array<number>(nTags).fill(0);
    tagOf.forEach((t, i) => {
      perTag[t] = Math.max(perTag[t] as number, res[i] as number);
    });
    const sorted = [...perTag].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] as number;
    let worstTag = 0;
    let worst = -Infinity;
    perTag.forEach((v, t) => {
      if (v > worst) {
        worst = v;
        worstTag = t;
      }
    });
    if (worst > 3 && worst > 2 * Math.max(median, 0.5)) {
      const keepSrc: [number, number][] = [];
      const keepDst: [number, number][] = [];
      src.forEach((p, i) => {
        if (tagOf[i] !== worstTag) {
          keepSrc.push(p as [number, number]);
          keepDst.push(dst[i] as [number, number]);
        }
      });
      if (keepSrc.length >= 8) {
        const refit = fit(keepSrc, keepDst);
        if (refit) {
          h = refit[0];
          res = refit[1];
        }
      }
    }
  }
  const maxRes = Math.max(...res);
  const meanRes = res.reduce((s, v) => s + v, 0) / Math.max(1, res.length);
  return [h, maxRes, meanRes];
}

function poseResid(a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[]): number {
  let worst = 0;
  for (let i = 0; i < 4; i++) {
    const p = a[i] as readonly [number, number];
    const q = b[i] as readonly [number, number];
    worst = Math.max(worst, Math.hypot(p[0] - q[0], p[1] - q[1]));
  }
  return worst;
}

/**
 * Per-receiver tracking state: predictor + what the last frame did, plus the settle/velocity layer
 * (session.rs). The receiver owns one; `noteLock` is called for every committed lock (any source),
 * `noteMiss` for every frame with no lock.
 */
export class TrackingState {
  readonly predictor = new PosePredictor();
  lastSource: TrackSource = TrackSource.None;
  cornerErrorPx = 0;
  tagsUsed = 0;
  lockedFrames = 0;
  misses = 0;
  /** Last committed (settled) corners, in frame order. */
  private reported: [number, number][] | null = null;
  /** Damped (EMA + clamp) per-corner velocity, for the ROI expansion. */
  private velocity: [number, number][] | null = null;
  /** Raw recent steps feeding the velocity damper (max VELOCITY_HISTORY). */
  private velocityHist: [number, number][][] = [];
  /** A tracked pose held as pending until it repeats (settle). */
  private pending: { corners: [number, number][]; count: number } | null = null;
  /** Grid-size key of the last committed lock; a change clears the velocity, history and pending pose. */
  private gridKey: number | null = null;
  /** Pixels per cell of the last committed lock (settle tolerance / clamp floor). */
  private pxPerCell: number | null = null;

  /**
   * Record a decoded lock. `pxPerCell` is the frame's pixels-per-cell (settle tolerance and velocity-clamp
   * floor); `gridKey` identifies the frame geometry (the grid size n) — a change clears the velocity and
   * any pending pose, because the centres are not the same points. A full-frame tag lock commits outright;
   * a tracked (ROI) lock that disagrees with the motion-model prediction by more than
   * `SETTLE_TOL_MODULES` modules is held as pending until it repeats `SETTLE_FRAMES` frames.
   */
  noteLock(
    corners: readonly (readonly [number, number])[],
    source: TrackSource,
    cornerErrorPx: number,
    tagsUsed: number,
    pxPerCell: number,
    gridKey: number,
  ): void {
    const pts = corners.map(([x, y]) => [x, y] as [number, number]);
    if (this.gridKey !== null && this.gridKey !== gridKey) {
      this.velocity = null;
      this.velocityHist = [];
      this.pending = null;
    }
    this.gridKey = gridKey;
    this.pxPerCell = pxPerCell;
    const tolPx = SETTLE_TOL_MODULES * Math.max(pxPerCell, 1);
    const isTracked = source === TrackSource.ApriltagRoi;
    const prediction = this.predictor.peek();
    if (isTracked && prediction && poseResid(pts, prediction) > tolPx) {
      // Disagreeing tracked pose: hold as pending (prediction keeps being reported) until it repeats.
      if (this.pending && poseResid(pts, this.pending.corners) <= tolPx) {
        this.pending.count++;
        if (this.pending.count >= SETTLE_FRAMES) {
          const pending = this.pending.corners;
          this.pending = null;
          this.commit(pending, source, cornerErrorPx, tagsUsed, pxPerCell);
        }
      } else {
        this.pending = { corners: pts, count: 1 };
      }
      // A pending pose still counts as a lock for the frame (it decoded), but it does not steer the
      // predictor until it settles.
      this.lastSource = source;
      this.cornerErrorPx = cornerErrorPx;
      this.tagsUsed = tagsUsed;
      this.lockedFrames++;
      this.misses = 0;
      return;
    }
    this.pending = null;
    this.commit(pts, source, cornerErrorPx, tagsUsed, pxPerCell);
  }

  private commit(
    corners: [number, number][],
    source: TrackSource,
    cornerErrorPx: number,
    tagsUsed: number,
    pxPerCell: number,
  ): void {
    // Velocity: EMA of the raw step, clamped per corner to 1.5x the recent median step magnitude
    // (floored at one module, so motion onset from rest is not clamped to zero).
    if (this.reported && this.misses === 0) {
      const reported = this.reported;
      const raw: [number, number][] = [0, 1, 2, 3].map((i) => {
        const c = corners[i] as [number, number];
        const r = reported[i] as [number, number];
        return [c[0] - r[0], c[1] - r[1]] as [number, number];
      });
      const floor = Math.max(pxPerCell, 1);
      const clamped: [number, number][] = [0, 1, 2, 3].map((i) => {
        const r = raw[i] as [number, number];
        if (this.velocityHist.length < 2) return r;
        const mags = this.velocityHist
          .map((s) => {
            const p = s[i] as [number, number];
            return Math.hypot(p[0], p[1]);
          })
          .sort((a, b) => a - b);
        const med = mags.length % 2 === 1 ? (mags[Math.floor(mags.length / 2)] as number) : ((mags[mags.length / 2 - 1] as number) + (mags[mags.length / 2] as number)) / 2;
        const cap = Math.max(VELOCITY_CLAMP * med, floor);
        const m = Math.hypot(r[0], r[1]);
        if (m <= cap) return r;
        return [(r[0] * cap) / m, (r[1] * cap) / m] as [number, number];
      });
      const vel = this.velocity;
      this.velocity = vel
        ? ([0, 1, 2, 3].map((i) => {
            const c = clamped[i] as [number, number];
            const v = vel[i] as [number, number];
            return [
              VELOCITY_EMA * c[0] + (1 - VELOCITY_EMA) * v[0],
              VELOCITY_EMA * c[1] + (1 - VELOCITY_EMA) * v[1],
            ] as [number, number];
          }) as [number, number][])
        : clamped;
      this.velocityHist.push(raw);
      if (this.velocityHist.length > VELOCITY_HISTORY) this.velocityHist.shift();
    }
    this.predictor.feed(corners);
    this.reported = corners;
    this.lastSource = source;
    this.cornerErrorPx = cornerErrorPx;
    this.tagsUsed = tagsUsed;
    this.lockedFrames++;
    this.misses = 0;
  }

  noteMiss(): void {
    this.misses++;
    this.lockedFrames = 0;
    this.lastSource = TrackSource.None;
    // A miss means the last velocity is stale, and keeping it would mis-aim the next track attempt.
    // (The holdover below still reports the last pose.) The predictor's own model survives: its last
    // step still predicts the next pose.
    this.velocity = null;
    this.velocityHist = [];
    this.pending = null;
  }

  /** True while a holdover pose may still be reported (misses below `LOCK_HOLD_FRAMES`, with a model). */
  holdoverActive(): boolean {
    return this.misses > 0 && this.misses < LOCK_HOLD_FRAMES && (this.predictor.hasModel() || this.reported !== null);
  }

  /**
   * ROI for the next frame from the motion-model prediction, or null with no model yet (caller falls back
   * to the last-lock ROI). The ROI is the predicted pose's 40%-padded box, expanded by the damped velocity
   * (tauri `apriltag_roi`), so a moving code stays inside.
   */
  predictedRoi(w: number, h: number): Roi | null {
    const predicted = this.predictor.predict();
    if (predicted) {
      const roi = roiForPose(predicted, w, h);
      if (!roi || !this.velocity) return roi;
      // Expand by the largest damped velocity component per axis.
      const vx = Math.max(...this.velocity.map((p) => Math.abs(p[0])));
      const vy = Math.max(...this.velocity.map((p) => Math.abs(p[1])));
      return [
        Math.max(roi[0] - vx, 0),
        Math.max(roi[1] - vy, 0),
        Math.min(roi[2] + vx, w),
        Math.min(roi[3] + vy, h),
      ];
    }
    if (!this.reported) return null;
    return roiForPose(this.reported, w, h);
  }

  /** Last committed corners (null before the first lock). */
  get lastCorners(): [number, number][] | null {
    return this.reported;
  }

  reset(): void {
    this.predictor.reset();
    this.lastSource = TrackSource.None;
    this.cornerErrorPx = 0;
    this.tagsUsed = 0;
    this.lockedFrames = 0;
    this.misses = 0;
    this.reported = null;
    this.velocity = null;
    this.velocityHist = [];
    this.pending = null;
    this.gridKey = null;
    this.pxPerCell = null;
  }
}
