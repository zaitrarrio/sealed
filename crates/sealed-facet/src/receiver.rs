//! The grid receive path per camera frame (ADR-0023): the native half of `FacetReceiver` (`receiver.ts`,
//! `tryGrid` → `decodeGrid` → `calibrate`). Pixels in, header ∥ payload bytes out. RaptorQ, descriptors and
//! keys stay on the JavaScript side (`FacetReceiver.pushFrameBytes`).
//!
//! State carried between frames, as in the TypeScript: the stream id once locked, per-tier channel calibration
//! (from calibration frames; an anchor-only fallback before one is seen), the last tier decoded (header probe
//! order), and temporal fusion statistics of frames that did not decode, keyed by header, so repeated captures of
//! the same symbol add up.

use std::collections::HashMap;
use std::time::Instant;

use crate::apriltag::{
    TagDetection, corner_sets_from_tags, detect_tags, detect_tags_seeded, detect_tags_upscaled,
};
use crate::calibrate::{
    ChannelCalibration, DEFAULT_SIGMA, anchor_calibration, default_calibration, fit_channel,
};
use crate::decode::{
    DemodConfig, DemodKind, FusionStats, HeaderCandidate, LdaMode, decode_data_demod,
    decode_headers, fuse_stats, observe,
};
use crate::demod_lda::LdaDemod;
use crate::detect::{
    CornerSet, GridDetector, grid_homography, grid_sizes_for, homography_corner_error,
    pixels_per_cell,
};
use crate::grid::calibration_picture;
use crate::header::{
    APRILTAG_CODEC_VERSION, FrameHeader, HEADER_BYTES, QUAD_FEC_CODEC_VERSION, header_crc_matches,
};
use crate::layout::{grid_layout_fec, grid_tier_for_size};
use crate::palette::palette_excess;
use crate::refine::{anchor_points, refine_homography};
use crate::tracking::{TrackSource, TrackingState, ZERO_TILE_LIMIT};
use crate::types::{
    DEFAULT_FEC_LEVEL, FrameType, GridTier, Homography, LumaPlane, ReceiveMetrics,
    ReceiveStageTimes, RgbaImage, grid_version_for_size,
};

const MAX_FUSION: usize = 48;
const MAX_CAL_RMS: f64 = 0.12;
const MAX_REFINE_RMS: f64 = 0.45;

struct Calibration {
    channel: ChannelCalibration,
    centroids: Vec<f32>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct FusionKey {
    tier: u8,
    r#type: FrameType,
    sbn: u8,
    esi: u32,
    stream_id: [u8; 4],
}

impl FusionKey {
    fn of(h: &FrameHeader) -> Self {
        Self {
            tier: h.tier,
            r#type: h.r#type,
            sbn: h.sbn,
            esi: h.esi,
            stream_id: h.stream_id,
        }
    }
}

/// Wall time per receiver stage of the last `push_timed`, in milliseconds (profiling aid; not part of the ABI).
#[doc(hidden)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StageTimes {
    pub detect: f64,
    pub refine: f64,
    pub observe: f64,
    pub headers: f64,
    pub data: f64,
    pub calibrate: f64,
}

/// A stage clock: `None` when timing is off (or on wasm32, where `Instant::now` is unavailable).
fn clock(enabled: bool) -> Option<Instant> {
    if enabled && cfg!(not(target_arch = "wasm32")) {
        Some(Instant::now())
    } else {
        None
    }
}

fn lap(start: Option<Instant>, slot: Option<&mut f64>) {
    if let (Some(t), Some(s)) = (start, slot) {
        *s += t.elapsed().as_secs_f64() * 1e3;
    }
}

pub struct GridDecoder {
    allowed: u16,
    fec_level: u8,
    timing: Option<StageTimes>,
    detector: GridDetector,
    stream_id: Option<[u8; 4]>,
    calibration: HashMap<GridTier, Calibration>,
    last_tier: Option<GridTier>,
    fusion: Vec<(FusionKey, FusionStats)>,
    frames: Vec<Vec<u8>>,
    last_pixels_per_cell: f64,
    /// Pixels per cell of each code decoded in the last push (Phase 2 dual-code); one entry per set that decoded.
    pixels_per_cell_list: Vec<f32>,
    /// Cell classifier for grid tiers (Phase 1b); `Sealed` is the default VAMP-only path.
    demod_kind: DemodKind,
    demod_mode: LdaMode,
    /// Per-tier LDA state (created lazily; survives across frames so learning accumulates).
    lda: HashMap<GridTier, LdaDemod>,
    /// Repacked RGBA copy of a frame delivered in another layout (`push_format`).
    rgba: Vec<u8>,
    /// Instrumentation of the last processed frame (Phase 0); see `ReceiveMetrics`.
    last_metrics: ReceiveMetrics,
    /// Per-push instrumentation accumulator, reset at the start of every `push_inner`.
    acc_crc_failed: Option<u32>,
    acc_observed: bool,
    acc_corner_error: Option<f64>,
    acc_track_source: Option<u8>,
    /// Phase 4 AprilTag experiment (default off; see `set_apriltag`). With it off the receiver is the
    /// pre-Phase-4 path exactly.
    apriltag: bool,
    /// Pose prediction / ROI / holdover state for the AprilTag experiment (unused while off).
    tracking: TrackingState,
}

impl GridDecoder {
    /// `tiers_mask` has bit t set for each allowed grid tier (1..=4, 6..=8); none set → `None`.
    pub fn new(tiers_mask: u16) -> Option<Self> {
        let allowed = tiers_mask & 0x1de; // bits 1–4 (grid/patch) and 6–8 (Mono/Quad/Octal)
        if allowed == 0 {
            return None;
        }
        Some(Self {
            allowed,
            fec_level: DEFAULT_FEC_LEVEL,
            timing: None,
            detector: GridDetector::new(),
            stream_id: None,
            calibration: HashMap::new(),
            last_tier: None,
            fusion: Vec::new(),
            frames: Vec::new(),
            last_pixels_per_cell: 0.0,
            pixels_per_cell_list: Vec::new(),
            demod_kind: DemodKind::Sealed,
            demod_mode: LdaMode::Priors,
            lda: HashMap::new(),
            rgba: Vec::new(),
            last_metrics: ReceiveMetrics::default(),
            acc_crc_failed: None,
            acc_observed: false,
            acc_corner_error: None,
            acc_track_source: None,
            apriltag: false,
            tracking: TrackingState::new(),
        })
    }

    /// AprilTag tracking experiment (Phase 4, opt-in, default off). Disabling it resets the tracking state,
    /// so re-enabling starts from a clean pose.
    pub fn set_apriltag(&mut self, enabled: bool) {
        self.apriltag = enabled;
        if !enabled {
            self.tracking.reset();
        }
    }

    /// Whether the AprilTag tracking experiment is on.
    pub fn apriltag(&self) -> bool {
        self.apriltag
    }

    fn allows(&self, t: GridTier) -> bool {
        self.allowed & (1u16 << t as u8) != 0
    }

    fn allows_tier4(&self) -> bool {
        self.allowed & (1u16 << 4) != 0
    }

    /// Negotiated FEC level for codec-v4 streams (ABI 5); takes effect on the next frame.
    pub fn set_fec(&mut self, level: u8) {
        if level <= 2 {
            self.fec_level = level;
        }
    }
    pub fn fec_level(&self) -> u8 {
        self.fec_level
    }

    /// Frames decoded by the last `push`: header ∥ payload (payload empty for a calibration frame).
    pub fn frames(&self) -> &[Vec<u8>] {
        &self.frames
    }

    pub fn pixels_per_cell(&self) -> f32 {
        self.last_pixels_per_cell as f32
    }

    /// Pixels per cell of each code decoded in the last push (Phase 2 dual-code); empty when nothing decoded.
    pub fn pixels_per_cell_list(&self) -> &[f32] {
        &self.pixels_per_cell_list
    }

    /// Cell classifier in use (Phase 1b); takes effect on the next frame.
    pub fn set_demod(&mut self, kind: DemodKind, mode: LdaMode) {
        self.demod_kind = kind;
        self.demod_mode = mode;
    }

    pub fn demod_kind(&self) -> DemodKind {
        self.demod_kind
    }

    /// LDA state for a tier (created once the tier first decodes with `DemodKind::Lda`).
    pub fn lda_state(&self, tier: GridTier) -> Option<&LdaDemod> {
        self.lda.get(&tier)
    }

    /// Instrumentation of the last processed frame (Phase 0). Before any push, every field reads absent
    /// (`None`) and the zero-tile streak is 0.
    pub fn last_metrics(&self) -> ReceiveMetrics {
        self.last_metrics
    }

    /// Records that a candidate frame was examined for CRC in this push (baseline 0 before any failure).
    fn note_candidate(&mut self) {
        if self.acc_crc_failed.is_none() {
            self.acc_crc_failed = Some(0);
        }
    }

    /// Records one CRC failure in this push.
    fn note_crc_failure(&mut self) {
        self.acc_crc_failed = Some(self.acc_crc_failed.unwrap_or(0) + 1);
    }

    /// Freezes the current push's instrumentation into `last_metrics`.
    fn finish_metrics(&mut self) {
        let streak = if self.acc_observed {
            0
        } else {
            self.last_metrics.zero_tile_streak + 1
        };
        // `StageTimes` accumulates from zero, so a bucket that never ran still reads exactly 0.0; only a
        // positive sum means the stage ran. RaptorQ lives on the JavaScript side and is never timed here.
        let stage_times = match &self.timing {
            Some(t) if cfg!(not(target_arch = "wasm32")) => {
                let bucket = |v: f64| if v > 0.0 { Some(v) } else { None };
                Some(ReceiveStageTimes {
                    detect_ms: bucket(t.detect + t.refine),
                    sample_ms: bucket(t.observe + t.calibrate),
                    rs_decode_ms: bucket(t.headers + t.data),
                    raptor_q_ms: None,
                })
            }
            _ => None,
        };
        self.last_metrics = ReceiveMetrics {
            track_source: self.acc_track_source,
            corner_error_px: self.acc_corner_error,
            crc_failed_tiles: self.acc_crc_failed,
            glare_suspect_tiles: None,
            stage_times,
            zero_tile_streak: streak,
        };
        // Phase 4 zero-tile watchdog (experiment only): three consecutive pushes with no observed tile
        // mean the pose is stale — drop the prediction rather than tracking a ghost.
        if self.apriltag && streak >= ZERO_TILE_LIMIT as u32 {
            self.tracking.reset();
        }
    }

    /// `push` for a frame in any supported pixel layout: BGRA (iOS) and RGB are repacked to RGBA first. Returns
    /// an empty slice for an inconsistent buffer.
    pub fn push_format(
        &mut self,
        data: &[u8],
        width: usize,
        height: usize,
        stride: usize,
        format: crate::types::PixelFormat,
    ) -> &[Vec<u8>] {
        if format == crate::types::PixelFormat::Rgba8
            && stride >= width * 4
            && data.len() >= stride * height
        {
            let img = RgbaImage {
                width,
                height,
                stride,
                data,
            };
            return self.push(&img);
        }
        let mut rgba = std::mem::take(&mut self.rgba);
        let ok = crate::types::to_rgba(data, width, height, stride, format, &mut rgba);
        if ok {
            let img = RgbaImage::new(width, height, &rgba);
            self.push(&img);
        } else {
            self.frames.clear();
        }
        self.rgba = rgba;
        &self.frames
    }

    /// Decodes one camera frame. Returns the frames found (also kept in `frames()` until the next push).
    pub fn push(&mut self, img: &RgbaImage<'_>) -> &[Vec<u8>] {
        self.timing = None;
        self.push_inner(img);
        &self.frames
    }

    /// `push` with wall time per stage (profiling aid for the tests; zero on wasm32).
    #[doc(hidden)]
    pub fn push_timed(&mut self, img: &RgbaImage<'_>) -> (&[Vec<u8>], StageTimes) {
        self.timing = Some(StageTimes::default());
        self.push_inner(img);
        let t = self.timing.take().unwrap_or_default();
        (&self.frames, t)
    }

    fn timed(&self) -> bool {
        self.timing.is_some()
    }

    fn push_inner(&mut self, img: &RgbaImage<'_>) {
        self.frames.clear();
        self.pixels_per_cell_list.clear();
        self.acc_crc_failed = None;
        self.acc_observed = false;
        self.acc_corner_error = None;
        self.acc_track_source = None;
        let t = clock(self.timed());
        let sets = self.detector.detect(img);
        lap(t, self.timing.as_mut().map(|s| &mut s.detect));
        let Some(luma) = self.detector.luma.take() else {
            self.finish_metrics();
            return;
        };
        // Phase 2 dual-code: every detected corner set is processed — the old first-success-wins
        // `break 'sets` is gone, so two codes of one stream in the same frame both decode in this push.
        // Phantom cross-sets are rejected downstream by the header CRC and the loop continues (see
        // `decode_grid`); the detector already groups corner clusters by fitted unit before combining them.
        // The patch modem keeps its early-out: it is a separate modem on its own fixed grid, and a valid
        // patch packet cannot come from a grid-tier frame.
        //
        // Phase 4: tag locks first (experiment only); the sealed finder sets are the fallback when no tag
        // lock decodes. With the experiment off this is exactly the pre-Phase-4 path.
        let mut decoded = 0usize;
        if self.apriltag {
            decoded += self.try_tags(img, &luma, &sets);
        }
        if decoded == 0 {
            decoded += self.try_finder_sets(img, &luma, &sets);
        }
        if self.apriltag && decoded == 0 && self.tracking.holdover_active() {
            // No lock from either path: report the motion-model prediction (it decodes nothing).
            self.acc_track_source = Some(TrackSource::Predicted.code());
        }
        self.detector.luma = Some(luma);
        self.finish_metrics();
    }

    /// Phase 4 AprilTag acquisition (experiment only). Seeded first: each finder corner set's homography
    /// samples the four tag zones (`detect_tags_seeded`) — sealed's near-black field percolates the
    /// strict-dark mask, so blind contour detection cannot isolate tags on a rendered grid (see
    /// `apriltag.rs`), and the finder is what proposes the geometry. The tag IDs canonicalize the set's
    /// rotation (v3 finder sets arrive in all four rotations) and identify the code, so two codes side by
    /// side lock as two poses. Blind contour detection (`detect_tags`, then 2x upscaled when tags were seen
    /// but no code reached two) runs only when the finder found no set at all to seed from. A tag set
    /// counts as a lock only when `decode_grid` accepts at least one frame from it — header RS + CRC and at
    /// least one codeword RS decode — so a biased tag quad can only miss, never lock. Returns frames
    /// accepted.
    fn try_tags(
        &mut self,
        img: &RgbaImage<'_>,
        luma: &LumaPlane,
        finder_sets: &[CornerSet],
    ) -> usize {
        let mut tags: Vec<TagDetection> = Vec::new();
        let mut roi_used = false;
        // Seeded acquisition over the finder sets (rotations of one geometry deduped; tags union across
        // sets so two codes side by side both lock).
        let mut seen_sets: Vec<[i64; 8]> = Vec::new();
        for fset in finder_sets {
            let mut key: [i64; 8] = [0; 8];
            for (i, p) in fset.points.iter().enumerate() {
                key[2 * i] = p[0].round() as i64;
                key[2 * i + 1] = p[1].round() as i64;
            }
            key.sort_unstable();
            if seen_sets.contains(&key) {
                continue;
            }
            seen_sets.push(key);
            for n in grid_sizes_for(fset) {
                let Some(h0) = grid_homography(fset, n, luma, APRILTAG_CODEC_VERSION) else {
                    continue;
                };
                let found = detect_tags_seeded(luma, fset, n, Some(h0));
                if !found.is_empty() {
                    tags.extend(found);
                    break;
                }
            }
        }
        if tags.is_empty() && finder_sets.is_empty() {
            // Blind contour fallback: ROI tags first, then the full frame, then 2x upscaled when tags were
            // seen but no code reached the 2-tag minimum.
            let roi = self.tracking.predicted_roi(luma.width, luma.height);
            tags = roi.map_or_else(Vec::new, |r| detect_tags(luma, Some(r)));
            roi_used = roi.is_some();
            if tags.is_empty() {
                tags = detect_tags(luma, None);
                roi_used = false;
            }
            if !tags.is_empty()
                && corner_sets_from_tags(&tags, self.detector.mid_clusters()).is_empty()
            {
                let up = detect_tags_upscaled(luma, if roi_used { roi } else { None });
                if !corner_sets_from_tags(&up, self.detector.mid_clusters()).is_empty() {
                    tags = up;
                }
            }
        }
        let sets = corner_sets_from_tags(&tags, self.detector.mid_clusters());
        if sets.is_empty() {
            self.tracking.note_miss();
            return 0;
        }
        let mut decoded = 0usize;
        for set in &sets {
            let tag_code = set.tag_code;
            for n in grid_sizes_for(set) {
                let tiers: Vec<GridTier> = grid_tier_for_size(n)
                    .into_iter()
                    .filter(|&t| self.allows(t))
                    .collect();
                if tiers.is_empty() {
                    continue;
                }
                let Some(coarse) = grid_homography(set, n, luma, APRILTAG_CODEC_VERSION) else {
                    continue;
                };
                let h = self.refine(luma, &coarse, &tiers, APRILTAG_CODEC_VERSION, tag_code);
                let count = self.decode_grid(img, &h, n, &tiers, APRILTAG_CODEC_VERSION, tag_code);
                if count > 0 {
                    let ppc = pixels_per_cell(&h, n);
                    if ppc > self.last_pixels_per_cell {
                        self.last_pixels_per_cell = ppc;
                    }
                    self.pixels_per_cell_list.push(ppc as f32);
                    let err_px = homography_corner_error(set, n, &h, APRILTAG_CODEC_VERSION);
                    self.acc_track_source = Some(if roi_used {
                        TrackSource::ApriltagRoi.code()
                    } else {
                        TrackSource::Apriltag.code()
                    });
                    self.acc_corner_error = err_px;
                    self.tracking.note_lock(
                        &set.points,
                        if roi_used {
                            TrackSource::ApriltagRoi
                        } else {
                            TrackSource::Apriltag
                        },
                        err_px.unwrap_or(0.0),
                        tags.iter().filter(|t| t.code == tag_code).count().min(u8::MAX as usize)
                            as u8,
                        ppc,
                        n,
                    );
                    decoded += count;
                }
            }
        }
        if decoded == 0 {
            self.tracking.note_miss();
        }
        decoded
    }

    /// The sealed finder path (pre-Phase-4 `push_inner` body, unchanged): every detected corner set is
    /// processed; returns frames accepted.
    fn try_finder_sets(
        &mut self,
        img: &RgbaImage<'_>,
        luma: &LumaPlane,
        sets: &[CornerSet],
    ) -> usize {
        let mut decoded = 0usize;
        'sets: for set in sets {
            // The patch modem is a separate modem on its own fixed 112×112 grid (tier 4, v1 only); it never
            // takes a version. Its homography is fitted at n = 112, where `grid_homography` ignores mid
            // anchors, so a v2 frame's mids cannot bend it.
            if self.allows_tier4()
                && let Some(h) = grid_homography(set, crate::patch_modem::PATCH_GRID_N, luma, 1)
            {
                let result = crate::patch_modem::decode_patch_field(luma, &h);
                if !result.valid_packets.is_empty() {
                    self.acc_observed = true;
                    self.last_pixels_per_cell =
                        pixels_per_cell(&h, crate::patch_modem::PATCH_GRID_N);
                    self.pixels_per_cell_list.push(self.last_pixels_per_cell as f32);
                    self.frames.extend(result.valid_packets);
                    break 'sets;
                }
            }

            for n in grid_sizes_for(set) {
                // The grid size identifies the codec version (v1: 112/144, v2: 120/152); every layout used for
                // this attempt must be that version's, or a v1 frame would be sampled with the v2 layout and
                // vice versa.
                let Some(version) = grid_version_for_size(n, None) else {
                    continue;
                };
                let tiers: Vec<GridTier> = grid_tier_for_size(n)
                    .into_iter()
                    .filter(|&t| self.allows(t))
                    .collect();
                if tiers.is_empty() {
                    continue;
                }
                let t = clock(self.timed());
                let Some(coarse) = grid_homography(set, n, luma, version) else {
                    continue;
                };
                let h = self.refine(luma, &coarse, &tiers, version, 0);
                lap(t, self.timing.as_mut().map(|s| &mut s.refine));
                self.acc_track_source = Some(0);
                self.acc_corner_error = homography_corner_error(set, n, &h, version);
                let count = self.decode_grid(img, &h, n, &tiers, version, 0);
                if count > 0 {
                    let ppc = pixels_per_cell(&h, n);
                    if ppc > self.last_pixels_per_cell {
                        self.last_pixels_per_cell = ppc;
                    }
                    self.pixels_per_cell_list.push(ppc as f32);
                    decoded += count;
                }
            }
        }
        decoded
    }

    fn refine(
        &self,
        luma: &crate::types::LumaPlane,
        coarse: &Homography,
        tiers: &[GridTier],
        version: u8,
        tag_code: u8,
    ) -> Homography {
        let tier = tiers
            .iter()
            .copied()
            .find(|t| self.calibration.contains_key(t))
            .unwrap_or(tiers[0]);
        let sigma = self
            .calibration
            .get(&tier)
            .map_or(DEFAULT_SIGMA, |c| c.channel.sigma);
        let pts = anchor_points(grid_layout_fec(tier, version, tag_code, self.fec_level), sigma);
        match refine_homography(luma, coarse, &pts) {
            Some(r) if r.rms < MAX_REFINE_RMS => r.h,
            _ => *coarse,
        }
    }

    fn calib_for(
        &self,
        tier: GridTier,
        img: &RgbaImage<'_>,
        h: &Homography,
        version: u8,
        tag_code: u8,
    ) -> Option<Calibration> {
        if let Some(c) = self.calibration.get(&tier) {
            return Some(Calibration {
                channel: c.channel.clone(),
                centroids: c.centroids.clone(),
            });
        }
        let layout = grid_layout_fec(tier, version, tag_code, self.fec_level);
        let fallback = anchor_calibration(img, h, layout, &default_calibration())?;
        Some(Calibration {
            channel: fallback,
            centroids: palette_excess(tier as u8),
        })
    }

    fn stream_matches(&self, h: &FrameHeader) -> bool {
        self.stream_id.is_none_or(|id| id == h.stream_id)
    }

    /// Decodes every header candidate of one corner set. Returns the number of frames accepted.
    /// Phase 2 dual-code: calibration success and data acceptance CONTINUE the candidate loop instead of
    /// returning early, so the second code's frame in the same push is decoded too (the TypeScript side
    /// mirrors this; the native decoder has no already-have skip, the JS `pushFrameBytes` layer dedupes).
    /// A CRC failure continues as before — a phantom cross-set fails the header CRC and the next candidate
    /// is tried.
    fn decode_grid(
        &mut self,
        img: &RgbaImage<'_>,
        h: &Homography,
        n: usize,
        tiers: &[GridTier],
        version: u8,
        tag_code: u8,
    ) -> usize {
        // Header strips are identical for all tiers of the same grid size; decode them with the first tier's layout.
        let probe_tier = match self.last_tier {
            Some(t) if tiers.contains(&t) => t,
            _ => tiers[0],
        };
        let t = clock(self.timed());
        let Some(probe_cal) = self.calib_for(probe_tier, img, h, version, tag_code) else {
            return 0;
        };
        let Some(probe) = observe(
            img,
            h,
            grid_layout_fec(probe_tier, version, tag_code, self.fec_level),
            &probe_cal.channel,
            &probe_cal.centroids,
        ) else {
            return 0;
        };
        self.acc_observed = true;
        lap(t, self.timing.as_mut().map(|s| &mut s.observe));
        let t = clock(self.timed());
        // The header version nibble is the authority for v2 vs v3 (same grid sizes): a candidate counts
        // only when its nibble is compatible with the grid size under this attempt's version. A v3 header
        // read under a v2 attempt (or vice versa) is a torn/misaligned read, never a frame.
        let candidates: Vec<HeaderCandidate> = decode_headers(&probe)
            .into_iter()
            .filter(|c| {
                let hv = c.header.version;
                let version_ok = if version == APRILTAG_CODEC_VERSION {
                    hv == APRILTAG_CODEC_VERSION
                } else {
                    hv == version || (version == 2 && hv == QUAD_FEC_CODEC_VERSION)
                };
                version_ok
                    && grid_version_for_size(n, Some(hv)) == Some(hv)
                    && GridTier::from_u8(c.header.tier).is_some_and(|t| tiers.contains(&t))
                    && self.stream_matches(&c.header)
            })
            .collect();
        lap(t, self.timing.as_mut().map(|s| &mut s.headers));
        let mut accepted = 0usize;
        for cand in candidates {
            let Some(tier) = GridTier::from_u8(cand.header.tier) else {
                continue;
            };
            let layout = grid_layout_fec(tier, cand.header.version, tag_code, self.fec_level);
            if layout.n != n {
                continue;
            }
            if cand.header.r#type == FrameType::Calibration {
                let t = clock(self.timed());
                let ok = self.calibrate(img, h, tier, &cand, cand.header.version, tag_code);
                lap(t, self.timing.as_mut().map(|s| &mut s.calibrate));
                if ok {
                    accepted += 1;
                }
                continue;
            }
            let (obs, owned);
            if std::ptr::eq(layout, probe.layout) {
                obs = &probe;
            } else {
                let t = clock(self.timed());
                let Some(cal) = self.calib_for(tier, img, h, cand.header.version, tag_code) else {
                    continue;
                };
                let Some(o) = observe(img, h, layout, &cal.channel, &cal.centroids) else {
                    continue;
                };
                lap(t, self.timing.as_mut().map(|s| &mut s.observe));
                self.acc_observed = true;
                owned = o;
                obs = &owned;
            }
            let key = FusionKey::of(&cand.header);
            let prior = self.fusion.iter().position(|(k, _)| *k == key);
            let t = clock(self.timed());
            let mut demod_cfg;
            let demod = if self.demod_kind == DemodKind::Lda {
                let lda = self.lda.entry(tier).or_insert_with(LdaDemod::default);
                demod_cfg = Some(DemodConfig {
                    kind: DemodKind::Lda,
                    mode: self.demod_mode,
                    lda,
                });
                demod_cfg.as_mut()
            } else {
                None
            };
            let res = decode_data_demod(obs, &cand, prior.map(|i| &self.fusion[i].1), demod);
            lap(t, self.timing.as_mut().map(|s| &mut s.data));
            if res.payload.is_some() {
                self.note_candidate();
            }
            let crc_ok = res
                .payload
                .as_ref()
                .is_some_and(|p| header_crc_matches(&cand.bytes, p));
            if res.payload.is_some() && !crc_ok {
                self.note_crc_failure();
            }
            if let Some(payload) = res.payload.filter(|_| crc_ok) {
                if let Some(i) = prior {
                    self.fusion.remove(i);
                }
                self.last_tier = Some(tier);
                if self.stream_matches(&cand.header) {
                    self.lock_stream(cand.header.stream_id);
                    let mut out = Vec::with_capacity(HEADER_BYTES + payload.len());
                    out.extend_from_slice(&cand.bytes);
                    out.extend_from_slice(&payload);
                    self.frames.push(out);
                    accepted += 1;
                }
                continue;
            }
            if let Some(stats) = res.stats {
                // decode_data already folded the prior into `stats`.
                if let Some(i) = prior {
                    self.fusion.remove(i);
                }
                self.fusion.push((key, stats));
                if self.fusion.len() > MAX_FUSION {
                    self.fusion.remove(0);
                }
            }
        }
        accepted
    }

    fn calibrate(
        &mut self,
        img: &RgbaImage<'_>,
        h: &Homography,
        tier: GridTier,
        cand: &HeaderCandidate,
        version: u8,
        tag_code: u8,
    ) -> bool {
        // The calibration frame's header CRC covers an empty payload; the header RS decode already verified it.
        self.note_candidate();
        if !header_crc_matches(&cand.bytes, &[]) {
            self.note_crc_failure();
            return false;
        }
        let layout = grid_layout_fec(tier, version, tag_code, self.fec_level);
        let Some(pic) = calibration_picture(layout, &cand.bytes) else {
            return false;
        };
        let default = default_calibration();
        let default_centroids = palette_excess(tier as u8);
        let (prev_channel, prev_centroids) = match self.calibration.get(&tier) {
            Some(c) => (&c.channel, c.centroids.as_slice()),
            None => (&default, default_centroids.as_slice()),
        };
        let Some(fit) = fit_channel(img, h, layout, &pic, prev_channel, prev_centroids, true)
        else {
            return false;
        };
        // NaN rms rejects, as the TypeScript `!(rms < MAX)` does.
        if fit.channel.rms.partial_cmp(&MAX_CAL_RMS) != Some(std::cmp::Ordering::Less) {
            return false;
        }
        self.calibration.insert(
            tier,
            Calibration {
                channel: fit.channel,
                centroids: fit.centroids,
            },
        );
        self.lock_stream(cand.header.stream_id);
        self.last_tier = Some(tier);
        self.frames.push(cand.bytes.to_vec());
        true
    }

    fn lock_stream(&mut self, id: [u8; 4]) {
        if self.stream_id.is_none() {
            self.stream_id = Some(id);
        }
    }
}

/// Keeps `fuse_stats` reachable for hosts that merge statistics across decoders (parity with the TypeScript API).
pub fn merge_fusion(a: &FusionStats, b: &FusionStats) -> FusionStats {
    fuse_stats(a, b)
}
