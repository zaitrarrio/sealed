//! AprilTag tracking state (Phase 4 experiment, default off) — port of
//! `packages/core/src/facet/tracking.ts` (itself a port of sealed-tauri's `tracking.rs` plus the
//! settle/velocity layer of its `session.rs`).
//!
//! `PosePredictor` is a per-corner second-order motion model (`2*step - prev_step`); `roi_for_pose`
//! pads the predicted pose by 40%; `fit_tag_pose` fits one homography over every tag corner of a code with
//! outlier rejection; `TrackingState` adds the settle/velocity layer (EMA 0.7 damping, 2-frame settle,
//! 5-frame holdover, 3-frame zero-tile watchdog).
//!
//! The IMU seam (`feed_imu`) is a signature only, NOT wired to any sensor in this port.

use crate::apriltag::{Roi, TagDetection};
use crate::homography::{homography_from_points, project};
use crate::types::Homography;

/// Where a reported pose came from. Codes are stable across the JS/native boundary
/// (`ReceiveMetrics.track_source`); `None` means no pose at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum TrackSource {
    None = 0,
    /// AprilTag lock from the full-frame tag list.
    Apriltag = 1,
    /// AprilTag lock from tags inside the predicted-pose ROI.
    ApriltagRoi = 2,
    /// Finder track: last pose nudged onto local dark mass (tauri-only; sealed reports finder locks as 0).
    FinderTrack = 3,
    /// Finder full search (tauri-only; sealed reports finder locks as 0).
    FinderFull = 4,
    /// Predicted pose holdover: no measurement this frame.
    Predicted = 5,
}

impl TrackSource {
    pub fn code(self) -> u8 {
        self as u8
    }
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Self::Apriltag,
            2 => Self::ApriltagRoi,
            3 => Self::FinderTrack,
            4 => Self::FinderFull,
            5 => Self::Predicted,
            _ => Self::None,
        }
    }
    pub fn is_tag(self) -> bool {
        matches!(self, Self::Apriltag | Self::ApriltagRoi)
    }
}

/// Frames a holdover pose is reported for before the lock is dropped (tauri `LOCK_HOLD_FRAMES`).
pub const LOCK_HOLD_FRAMES: u32 = 5;
/// Consecutive zero-tile frames before the tracked pose is dropped (tauri `ZERO_TILE_LIMIT`).
pub const ZERO_TILE_LIMIT: u32 = 3;
/// EMA weight on the new (clamped) step (tauri `VELOCITY_EMA`).
pub const VELOCITY_EMA: f64 = 0.7;
/// A new step may not exceed this multiple of the recent median step magnitude (tauri `VELOCITY_CLAMP`).
pub const VELOCITY_CLAMP: f64 = 1.5;
/// Raw one-frame steps kept for the velocity damper (tauri `VELOCITY_HISTORY`).
pub const VELOCITY_HISTORY: usize = 4;
/// Frames a tracked pose that disagrees with the motion model must repeat before it is committed
/// (tauri `SETTLE_FRAMES`).
pub const SETTLE_FRAMES: u32 = 2;
/// A tracked pose further than this (modules) from the prediction is held as pending
/// (tauri `SETTLE_TOL_MODULES`).
pub const SETTLE_TOL_MODULES: f64 = 1.5;

/// Per-corner second-order motion model, with an optional IMU term.
///
/// `feed` is called with each committed lock's corners (in frame order); `predict` extrapolates the next
/// corners. `feed_imu` stores one frame's gyro/accel sample, applied by the next `predict` and then cleared,
/// so a stale sensor sample can never steer a later frame.
#[derive(Clone, Debug, Default)]
pub struct PosePredictor {
    last: Option<[[f64; 2]; 4]>,
    step: Option<[[f64; 2]; 4]>,
    prev_step: Option<[[f64; 2]; 4]>,
    /// Last IMU sample: (gyro_z rad/s, accel_x px/s^2, accel_y px/s^2, dt s).
    imu: Option<[f64; 4]>,
    /// True once an IMU sample has ever been fed (sensor path live).
    pub imu_available: bool,
}

impl PosePredictor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(&mut self, corners: &[[f64; 2]; 4]) {
        if let Some(last) = self.last {
            let step: [[f64; 2]; 4] = std::array::from_fn(|i| {
                [corners[i][0] - last[i][0], corners[i][1] - last[i][1]]
            });
            self.prev_step = self.step;
            self.step = Some(step);
        }
        self.last = Some(*corners);
    }

    /// One IMU sample for the next prediction. `gyro_z` is rad/s about the camera axis (positive =
    /// clockwise on screen, y-down); `accel` is px/s^2 in image coordinates; `dt_s` is the sample interval.
    /// The caller converts device units: native ARKit / ARCore rotation-rate and user-acceleration, or a
    /// `DeviceMotionEvent` (`rotationRate.alpha` in deg/s -> rad/s, `accelerationIncludingGravity` minus
    /// gravity, scaled by the current px/module). Signature only — NOT wired to any sensor in this port.
    pub fn feed_imu(&mut self, gyro_z_rad_s: f64, accel_x: f64, accel_y: f64, dt_s: f64) {
        if !dt_s.is_finite() || dt_s <= 0.0 || dt_s > 1.0 {
            return;
        }
        self.imu = Some([gyro_z_rad_s, accel_x, accel_y, dt_s]);
        self.imu_available = true;
    }

    /// Predicted corners for the next frame, or `None` with no motion model yet. Second-order extrapolation
    /// first, then the IMU term.
    pub fn predict(&mut self) -> Option<[[f64; 2]; 4]> {
        let mut out = self.peek()?;
        if let Some([gyro, ax, ay, dt]) = self.imu.take() {
            // Rotate about the centroid by gyro*dt; translate by 0.5*a*dt^2 (the optical step already
            // carries velocity).
            let cx = out.iter().map(|p| p[0]).sum::<f64>() / 4.0;
            let cy = out.iter().map(|p| p[1]).sum::<f64>() / 4.0;
            let ang = gyro * dt;
            let (c, s) = (ang.cos(), ang.sin());
            let (tx, ty) = (0.5 * ax * dt * dt, 0.5 * ay * dt * dt);
            for p in out.iter_mut() {
                let dx = p[0] - cx;
                let dy = p[1] - cy;
                p[0] = cx + dx * c - dy * s + tx;
                p[1] = cy + dx * s + dy * c + ty;
            }
        }
        Some(out)
    }

    /// Predicted corners without consuming the IMU sample.
    pub fn peek(&self) -> Option<[[f64; 2]; 4]> {
        let last = self.last?;
        let step = self.step?;
        Some(std::array::from_fn(|i| {
            let s = step[i];
            let l = last[i];
            let s2: [f64; 2] = match self.prev_step {
                Some(prev) => [2.0 * s[0] - prev[i][0], 2.0 * s[1] - prev[i][1]],
                None => s,
            };
            [l[0] + s2[0], l[1] + s2[1]]
        }))
    }

    pub fn has_model(&self) -> bool {
        self.step.is_some()
    }

    pub fn reset(&mut self) {
        self.last = None;
        self.step = None;
        self.prev_step = None;
        self.imu = None;
        self.imu_available = false;
    }
}

/// ROI around predicted corners: bounding box expanded by 40% of its span (same pad as the old last-lock
/// ROI), clamped to the frame. `None` with no prediction.
pub fn roi_for_pose(corners: &[[f64; 2]; 4], w: usize, h: usize) -> Option<Roi> {
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = 0.0f64;
    let mut y1 = 0.0f64;
    for p in corners {
        x0 = x0.min(p[0]);
        y0 = y0.min(p[1]);
        x1 = x1.max(p[0]);
        y1 = y1.max(p[1]);
    }
    let span = (x1 - x0).max(y1 - y0).max(1.0);
    let pad = span * 0.4;
    Some([
        (x0 - pad).max(0.0),
        (y0 - pad).max(0.0),
        (x1 + pad).min(w as f64),
        (y1 + pad).min(h as f64),
    ])
}

/// Tags whose centre falls inside `roi` (cheap filter on an already detected tag list — this is what makes
/// the ROI pass free, where the old code re-ran the whole contour detector for the ROI and again for the
/// full frame).
pub fn tags_in_roi<'a>(tags: &'a [TagDetection], roi: Option<Roi>) -> Vec<&'a TagDetection> {
    let Some([x0, y0, x1, y1]) = roi else {
        return tags.iter().collect();
    };
    tags.iter()
        .filter(|t| t.centre[0] >= x0 && t.centre[0] <= x1 && t.centre[1] >= y0 && t.centre[1] <= y1)
        .collect()
}

/// Fit one homography over every tag corner of a code, rejecting the worst tag when its corners disagree
/// with the rest.
///
/// `src`/`dst` are module->pixel correspondences (4 per tag, in tag order); `tag_of[i]` is which tag
/// correspondence `i` belongs to. Returns `(homography, max_residual_px, mean_residual_px)`, where the
/// residuals are the fit's own corner errors — the tag corner error the backchannel reports. `None` with
/// fewer than 4 correspondences or a degenerate fit.
///
/// Outlier rule: with >= 3 tags, if the worst tag's max residual is over 3 px *and* over twice the median
/// tag residual, drop that tag and refit (needs >= 2 tags left). A biased contour corner (~8 px under blur)
/// is exactly this case; a uniformly noisy frame has all tags bad together and no tag is dropped.
pub fn fit_tag_pose(
    src: &[[f64; 2]],
    dst: &[[f64; 2]],
    tag_of: &[usize],
) -> Option<(Homography, f64, f64)> {
    if src.len() < 4 || src.len() != dst.len() || src.len() != tag_of.len() {
        return None;
    }
    let fit = |s: &[[f64; 2]], d: &[[f64; 2]]| -> Option<(Homography, Vec<f64>)> {
        let h = homography_from_points(s, d)?;
        let res = s
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let [u, v] = project(&h, p[0], p[1]);
                (u - d[i][0]).hypot(v - d[i][1])
            })
            .collect();
        Some((h, res))
    };
    let (mut h, mut res) = fit(src, dst)?;
    let n_tags = tag_of.iter().max().map_or(0, |m| m + 1);
    if n_tags >= 3 {
        // Per-tag worst residual.
        let mut per_tag = vec![0.0f64; n_tags];
        for (i, &t) in tag_of.iter().enumerate() {
            per_tag[t] = per_tag[t].max(res[i]);
        }
        let mut sorted = per_tag.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let median = sorted[sorted.len() / 2];
        let (worst_tag, worst) = per_tag
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(t, &v)| (t, v))
            .unwrap_or((0, f64::NEG_INFINITY));
        if worst > 3.0 && worst > 2.0 * median.max(0.5) {
            let keep_src: Vec<[f64; 2]> = src
                .iter()
                .enumerate()
                .filter(|(i, _)| tag_of[*i] != worst_tag)
                .map(|(_, p)| *p)
                .collect();
            let keep_dst: Vec<[f64; 2]> = dst
                .iter()
                .enumerate()
                .filter(|(i, _)| tag_of[*i] != worst_tag)
                .map(|(_, p)| *p)
                .collect();
            if keep_src.len() >= 8 {
                if let Some((h2, res2)) = fit(&keep_src, &keep_dst) {
                    h = h2;
                    res = res2;
                }
            }
        }
    }
    let max_res = res.iter().fold(0.0f64, |a, &b| a.max(b));
    let mean_res = res.iter().sum::<f64>() / res.len().max(1) as f64;
    Some((h, max_res, mean_res))
}

fn pose_resid(a: &[[f64; 2]; 4], b: &[[f64; 2]; 4]) -> f64 {
    let mut worst = 0.0f64;
    for i in 0..4 {
        worst = worst.max((a[i][0] - b[i][0]).hypot(a[i][1] - b[i][1]));
    }
    worst
}

/// Per-receiver tracking state: predictor + what the last frame did, plus the settle/velocity layer
/// (session.rs). The receiver owns one; `note_lock` is called for every committed lock (any source),
/// `note_miss` for every frame with no lock.
#[derive(Clone, Debug, Default)]
pub struct TrackingState {
    pub predictor: PosePredictor,
    pub last_source: TrackSource,
    pub corner_error_px: f64,
    pub tags_used: u8,
    pub locked_frames: u32,
    pub misses: u32,
    /// Last committed (settled) corners, in frame order.
    reported: Option<[[f64; 2]; 4]>,
    /// Damped (EMA + clamp) per-corner velocity, for the ROI expansion.
    velocity: Option<[[f64; 2]; 4]>,
    /// Raw recent steps feeding the velocity damper (max [`VELOCITY_HISTORY`]).
    velocity_hist: Vec<[[f64; 2]; 4]>,
    /// A tracked pose held as pending until it repeats (settle).
    pending: Option<([[f64; 2]; 4], u32)>,
    /// Grid-size key of the last committed lock; a change clears the velocity, history and pending pose.
    grid_key: Option<usize>,
    /// Pixels per cell of the last committed lock (settle tolerance / clamp floor).
    px_per_cell: Option<f64>,
}

impl Default for TrackSource {
    fn default() -> Self {
        Self::None
    }
}

impl TrackingState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a decoded lock. `px_per_cell` is the frame's pixels-per-cell (settle tolerance and
    /// velocity-clamp floor); `grid_key` identifies the frame geometry (the grid size n) — a change clears
    /// the velocity and any pending pose, because the centres are not the same points. A full-frame tag lock
    /// commits outright; a tracked (ROI) lock that disagrees with the motion-model prediction by more than
    /// [`SETTLE_TOL_MODULES`] modules is held as pending until it repeats [`SETTLE_FRAMES`] frames.
    pub fn note_lock(
        &mut self,
        corners: &[[f64; 2]; 4],
        source: TrackSource,
        corner_error_px: f64,
        tags_used: u8,
        px_per_cell: f64,
        grid_key: usize,
    ) {
        if self.grid_key.is_some_and(|g| g != grid_key) {
            self.velocity = None;
            self.velocity_hist.clear();
            self.pending = None;
        }
        self.grid_key = Some(grid_key);
        self.px_per_cell = Some(px_per_cell);
        let tol_px = SETTLE_TOL_MODULES * px_per_cell.max(1.0);
        let is_tracked = source == TrackSource::ApriltagRoi;
        let prediction = self.predictor.peek();
        if is_tracked && let Some(prediction) = prediction
            && pose_resid(corners, &prediction) > tol_px
        {
            // Disagreeing tracked pose: hold as pending (prediction keeps being reported) until it repeats.
            if let Some((pending, count)) = self.pending
                && pose_resid(corners, &pending) <= tol_px
            {
                let count = count + 1;
                if count >= SETTLE_FRAMES {
                    self.pending = None;
                    self.commit(&pending, source, corner_error_px, tags_used, px_per_cell);
                } else {
                    self.pending = Some((pending, count));
                }
            } else {
                self.pending = Some((*corners, 1));
            }
            // A pending pose still counts as a lock for the frame (it decoded), but it does not steer the
            // predictor until it settles.
            self.last_source = source;
            self.corner_error_px = corner_error_px;
            self.tags_used = tags_used;
            self.locked_frames += 1;
            self.misses = 0;
            return;
        }
        self.pending = None;
        self.commit(corners, source, corner_error_px, tags_used, px_per_cell);
    }

    fn commit(
        &mut self,
        corners: &[[f64; 2]; 4],
        source: TrackSource,
        corner_error_px: f64,
        tags_used: u8,
        px_per_cell: f64,
    ) {
        // Velocity: EMA of the raw step, clamped per corner to 1.5x the recent median step magnitude
        // (floored at one module, so motion onset from rest is not clamped to zero).
        if let Some(reported) = self.reported
            && self.misses == 0
        {
            let raw: [[f64; 2]; 4] = std::array::from_fn(|i| {
                [corners[i][0] - reported[i][0], corners[i][1] - reported[i][1]]
            });
            let floor = px_per_cell.max(1.0);
            let clamped: [[f64; 2]; 4] = std::array::from_fn(|i| {
                let r = raw[i];
                if self.velocity_hist.len() < 2 {
                    return r;
                }
                let mut mags: Vec<f64> = self
                    .velocity_hist
                    .iter()
                    .map(|s| s[i][0].hypot(s[i][1]))
                    .collect();
                mags.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let med = if mags.len() % 2 == 1 {
                    mags[mags.len() / 2]
                } else {
                    (mags[mags.len() / 2 - 1] + mags[mags.len() / 2]) / 2.0
                };
                let cap = (VELOCITY_CLAMP * med).max(floor);
                let m = r[0].hypot(r[1]);
                if m <= cap {
                    r
                } else {
                    [r[0] * cap / m, r[1] * cap / m]
                }
            });
            self.velocity = Some(match self.velocity {
                Some(vel) => std::array::from_fn(|i| {
                    [
                        VELOCITY_EMA * clamped[i][0] + (1.0 - VELOCITY_EMA) * vel[i][0],
                        VELOCITY_EMA * clamped[i][1] + (1.0 - VELOCITY_EMA) * vel[i][1],
                    ]
                }),
                None => clamped,
            });
            self.velocity_hist.push(raw);
            if self.velocity_hist.len() > VELOCITY_HISTORY {
                self.velocity_hist.remove(0);
            }
        }
        self.predictor.feed(corners);
        self.reported = Some(*corners);
        self.last_source = source;
        self.corner_error_px = corner_error_px;
        self.tags_used = tags_used;
        self.locked_frames += 1;
        self.misses = 0;
    }

    pub fn note_miss(&mut self) {
        self.misses += 1;
        self.locked_frames = 0;
        self.last_source = TrackSource::None;
        // A miss means the last velocity is stale, and keeping it would mis-aim the next track attempt.
        // (The holdover below still reports the last pose.) The predictor's own model survives: its last
        // step still predicts the next pose.
        self.velocity = None;
        self.velocity_hist.clear();
        self.pending = None;
    }

    /// True while a holdover pose may still be reported (misses below [`LOCK_HOLD_FRAMES`], with a model).
    pub fn holdover_active(&self) -> bool {
        self.misses > 0 && self.misses < LOCK_HOLD_FRAMES && (self.predictor.has_model() || self.reported.is_some())
    }

    /// ROI for the next frame from the motion-model prediction, or `None` with no model yet (caller falls
    /// back to the last-lock ROI). The ROI is the predicted pose's 40%-padded box, expanded by the damped
    /// velocity (tauri `apriltag_roi`), so a moving code stays inside.
    pub fn predicted_roi(&mut self, w: usize, h: usize) -> Option<Roi> {
        if let Some(predicted) = self.predictor.predict() {
            let roi = roi_for_pose(&predicted, w, h)?;
            let Some(velocity) = self.velocity else {
                return Some(roi);
            };
            // Expand by the largest damped velocity component per axis.
            let vx = velocity.iter().map(|p| p[0].abs()).fold(0.0f64, f64::max);
            let vy = velocity.iter().map(|p| p[1].abs()).fold(0.0f64, f64::max);
            return Some([
                (roi[0] - vx).max(0.0),
                (roi[1] - vy).max(0.0),
                (roi[2] + vx).min(w as f64),
                (roi[3] + vy).min(h as f64),
            ]);
        }
        let reported = self.reported?;
        roi_for_pose(&reported, w, h)
    }

    /// Last committed corners (`None` before the first lock).
    pub fn last_corners(&self) -> Option<[[f64; 2]; 4]> {
        self.reported
    }

    pub fn reset(&mut self) {
        self.predictor.reset();
        self.last_source = TrackSource::None;
        self.corner_error_px = 0.0;
        self.tags_used = 0;
        self.locked_frames = 0;
        self.misses = 0;
        self.reported = None;
        self.velocity = None;
        self.velocity_hist.clear();
        self.pending = None;
        self.grid_key = None;
        self.px_per_cell = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apriltag::{CODEWORDS, CODE_A_IDS};

    fn square(x0: f64, y0: f64, s: f64) -> [[f64; 2]; 4] {
        [[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s]]
    }

    #[test]
    fn predictor_extrapolates_constant_pan() {
        let mut p = PosePredictor::new();
        assert!(p.predict().is_none());
        p.feed(&square(0.0, 0.0, 100.0));
        p.feed(&square(10.0, 0.0, 100.0));
        let next = p.predict().unwrap();
        // Constant step of +10: second-order predicts +10 again.
        assert!((next[0][0] - 20.0).abs() < 1e-9);
        assert!((next[0][1]).abs() < 1e-9);
    }

    #[test]
    fn predictor_second_order_tracks_acceleration() {
        let mut p = PosePredictor::new();
        p.feed(&square(0.0, 0.0, 100.0));
        p.feed(&square(10.0, 0.0, 100.0));
        p.feed(&square(30.0, 0.0, 100.0)); // step grew 10 -> 20
        let next = p.predict().unwrap();
        // 2*20 - 10 = +30 from 30 -> 60.
        assert!((next[0][0] - 60.0).abs() < 1e-9);
    }

    #[test]
    fn predictor_imu_rotates_about_centroid() {
        let mut p = PosePredictor::new();
        p.feed(&square(0.0, 0.0, 100.0));
        p.feed(&square(0.0, 0.0, 100.0)); // zero optical step
        // 90 deg/s for 1 s about the centroid (50, 50): TL (0,0) -> (100, 0).
        p.feed_imu(std::f64::consts::FRAC_PI_2, 0.0, 0.0, 1.0);
        assert!(p.imu_available);
        let next = p.predict().unwrap();
        assert!((next[0][0] - 100.0).abs() < 1e-6, "got {:?}", next[0]);
        assert!((next[0][1] - 0.0).abs() < 1e-6, "got {:?}", next[0]);
        // IMU sample is consumed: the next prediction is optical only.
        let again = p.predict().unwrap();
        assert!((again[0][0] - 0.0).abs() < 1e-9);
    }

    #[test]
    fn predictor_rejects_bad_imu_dt() {
        let mut p = PosePredictor::new();
        p.feed_imu(1.0, 0.0, 0.0, 0.0);
        assert!(!p.imu_available);
        p.feed_imu(1.0, 0.0, 0.0, f64::NAN);
        assert!(!p.imu_available);
    }

    #[test]
    fn roi_contains_predicted_corners_and_clamps() {
        let roi = roi_for_pose(&square(100.0, 100.0, 200.0), 400, 400).unwrap();
        // 40% of 200 span = 80 pad: (20, 20, 380, 380).
        assert_eq!(roi, [20.0, 20.0, 380.0, 380.0]);
        let roi = roi_for_pose(&square(-50.0, -50.0, 100.0), 400, 400).unwrap();
        assert_eq!(roi[0], 0.0);
        assert_eq!(roi[1], 0.0);
    }

    #[test]
    fn fit_tag_pose_rejects_a_biased_tag() {
        // True homography: scale 4, translate (20, 30).
        let h = homography_from_points(
            &[[0.0, 0.0], [8.0, 0.0], [8.0, 8.0], [0.0, 8.0]],
            &[[20.0, 30.0], [52.0, 30.0], [52.0, 62.0], [20.0, 62.0]],
        )
        .unwrap();
        // Four tags at the frame corners, 4 corners each in module space.
        let mut src = Vec::new();
        let mut dst = Vec::new();
        let mut tag_of = Vec::new();
        for (t, (ox, oy)) in [(0.0, 0.0), (100.0, 0.0), (100.0, 100.0), (0.0, 100.0)]
            .iter()
            .enumerate()
        {
            for (dx, dy) in [(0.0, 0.0), (8.0, 0.0), (8.0, 8.0), (0.0, 8.0)] {
                src.push([ox + dx, oy + dy]);
                dst.push(project(&h, ox + dx, oy + dy));
                tag_of.push(t);
            }
        }
        // Corrupt tag 3 (index 3) by +10 px on every corner: the biased
        // contour corner ADR-0027 measured (~8 px under blur).
        for corner in dst.iter_mut().skip(12) {
            corner[0] += 10.0;
        }
        let (h2, max_res, mean_res) = fit_tag_pose(&src, &dst, &tag_of).unwrap();
        // After dropping tag 3 the fit is on the remaining exact tags.
        // Tolerance is 1.5 px, not 0.5: `Homography::from_points` solves
        // normal equations, which carry ~1 px error on tag corners
        // clustered in 8x8 groups — without the rejection the residual
        // is ~5 px, so 1.5 still proves the biased tag was dropped.
        assert!(max_res < 1.5, "max residual {max_res}");
        assert!(mean_res < 1.5, "mean residual {mean_res}");
        // Spot-check near a kept tag, not at the frame centre: the tag
        // corners cluster in 8x8 groups, so a ~1 px fit error amplifies
        // far from every cluster — which is exactly why `evaluate_pose`
        // refines the seed on alignments and mid anchors afterwards.
        let p = project(&h2, 4.0, 4.0);
        assert!((p[0] - 36.0).abs() < 2.0 && (p[1] - 46.0).abs() < 2.0);
        let _ = (CODE_A_IDS, CODEWORDS);
    }

    #[test]
    fn fit_tag_pose_keeps_uniform_noise() {
        let h = homography_from_points(
            &[[0.0, 0.0], [8.0, 0.0], [8.0, 8.0], [0.0, 8.0]],
            &[[0.0, 0.0], [16.0, 0.0], [16.0, 16.0], [0.0, 16.0]],
        )
        .unwrap();
        let mut src = Vec::new();
        let mut dst = Vec::new();
        let mut tag_of = Vec::new();
        for (t, (ox, oy)) in [(0.0, 0.0), (50.0, 0.0), (0.0, 50.0)].iter().enumerate() {
            for (dx, dy) in [(0.0, 0.0), (8.0, 0.0), (8.0, 8.0), (0.0, 8.0)] {
                src.push([ox + dx, oy + dy]);
                // Same +1.5 px bias on every corner: no tag is an outlier.
                let p = project(&h, ox + dx, oy + dy);
                dst.push([p[0] + 1.5, p[1]]);
                tag_of.push(t);
            }
        }
        let (_, max_res, _) = fit_tag_pose(&src, &dst, &tag_of).unwrap();
        assert!(max_res < 3.0, "uniform noise must not trigger a drop: {max_res}");
    }

    #[test]
    fn track_source_codes_round_trip() {
        for code in 0..=5u8 {
            assert_eq!(TrackSource::from_code(code).code(), code);
        }
        assert_eq!(TrackSource::from_code(99), TrackSource::None);
        assert_eq!(TrackSource::None.code(), 0);
        assert!(TrackSource::Apriltag.is_tag());
        assert!(!TrackSource::FinderFull.is_tag());
    }

    #[test]
    fn tracking_state_holdover_and_settle() {
        let mut t = TrackingState::new();
        t.note_lock(&square(100.0, 100.0, 200.0), TrackSource::Apriltag, 0.5, 4, 8.0, 120);
        assert_eq!(t.last_source, TrackSource::Apriltag);
        assert_eq!(t.locked_frames, 1);
        assert!(!t.holdover_active());
        for _ in 0..LOCK_HOLD_FRAMES - 1 {
            t.note_miss();
            assert!(t.holdover_active());
        }
        t.note_miss();
        assert!(!t.holdover_active());
    }
}
