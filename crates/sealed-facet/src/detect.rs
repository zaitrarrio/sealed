//! Anchor detection and homography estimation for Facet grid frames (spec §7.6 step 2). Port of
//! `packages/core/src/facet/detect.ts`.
//!
//! 1. Linear-light luma of the camera image, binarized against a local mean (integral image) with an absolute
//!    floor relative to the image's white level, so blurred one-cell dark bands stay dark.
//! 2. Every row is run-length encoded and searched for "light, interior, light" where the interior matches one of
//!    the four anchor interiors (`layout`) by run ratios. Each row hit is cross-checked with a vertical scan
//!    through its center and a second horizontal scan through the vertical center, which rejects lines that do
//!    not pass through the anchor's central 2 × 2 cells. Verified hits are clustered per corner type.
//! 3. Candidate corner sets (one cluster per corner) are ranked by hit count and checked for convex geometry and
//!    consistent cell size; the grid size N is inferred from anchor spacing (and confirmed by the header later).
//! 4. Homography from the four anchor centers (DLT), then refined: along lines through each anchor center the
//!    receiver finds the band-1 → band-0 edges at ±3 cells with sub-pixel interpolation and re-centers the anchor.
//!
//! Codec v2 (ADR-0025) adds a 6 × 6 mid-edge lock anchor on each edge, interior runs [1, 2, 1]. Mid anchors are
//! found by the same row scan with their own template, clustered separately, and attached to a corner set when
//! they sit at the predicted edge midpoint with a fitted unit matching the corners'. The homography is then
//! fitted to eight points (least squares). When no complete corner set exists but all four mids are found, the
//! frame is bounded from the mids alone (corners derived, all four rotations tried; the header CRC
//! disambiguates the rotation). Corner/mid classification is by fitted unit, not by fit residual (see
//! `find_matches`): a window can yield both a corner match and a mid match, and the unit gates sort out which
//! one is real.
//!
//! Every ordering, tie-break, early exit and bound of the JavaScript detector is preserved: the fixtures record
//! its output. Negated comparisons (`!(x > y)`) are kept on purpose: they reject NaN like the reference.

#![allow(clippy::neg_cmp_op_on_partial_ord)]

use crate::homography::{homography_from_4, homography_from_points, project};
use crate::layout::{
    ANCHOR_CELLS, ANCHOR_INTERIOR_RUNS, MID_ID, MID_INTERIOR_RUNS, mid_center_points,
};
use crate::palette::srgb_to_linear_8;
use crate::parallel::{par_rows, parts_for};
use crate::header::APRILTAG_CODEC_VERSION;
use crate::types::{Homography, LumaPlane, RgbaImage, TIERS, V1_GRID};

/// A candidate set of the four anchor centers.
#[derive(Clone, Debug, PartialEq)]
pub struct CornerSet {
    /// Image positions of the TL, TR, BR, BL anchor centers.
    pub points: [[f64; 2]; 4],
    /// Mean cell size in pixels estimated from the anchors' run lengths.
    pub unit: f64,
    pub score: f64,
    /// Image positions of the mid-edge lock anchors (top, right, bottom, left); `None` where not found.
    /// Present only on v2 frames; the homography is fitted to the corners plus every mid listed here.
    pub mids: [Option<[f64; 2]>; 4],
    /// Codec version this set was built for (Phase 4): 0 = unknown (finder set — the version is derived
    /// from the grid size / header nibble by the caller), 3 = AprilTag set from `corner_sets_from_tags`.
    pub version: u8,
    /// AprilTag code of the set (v3 only; 0 = A, 1 = B).
    pub tag_code: u8,
    /// Max tag-corner residual (px) of the tag pose fit (v3 only).
    pub tag_corner_error_px: Option<f64>,
}

/// A mid-edge anchor cluster as the tag path consumes it: centre, fitted unit, hit weight.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AnchorCluster {
    pub x: f64,
    pub y: f64,
    pub unit: f64,
    pub w: f64,
}

/// Anchor identity: 0–3 = corner (TL, TR, BR, BL), 4 = mid-edge lock anchor (ADR-0025).
pub type AnchorId = usize;

#[derive(Clone, Copy, Debug)]
struct Match {
    a: i32,
    b: i32,
    id: AnchorId,
    unit: f64,
}

#[derive(Clone, Copy, Debug)]
struct Cluster {
    id: AnchorId,
    sx: f64,
    sy: f64,
    su: f64,
    w: f64,
}

const MIN_UNIT_PX: f64 = 2.5;
/// Largest per-run deviation (in cells) from an anchor template after fitting unit and erosion.
const MAX_RUN_ERROR: f64 = 0.5;
/// Binarization windows as divisors of the shorter image side (radius = side / divisor), tried in order.
const BIN_WINDOW_DIVISORS: [f64; 2] = [64.0, 20.0];
/// Bounds the work on adversarial images (each row hit costs up to four line scans).
const MAX_ROW_HITS: usize = 60000;
/// Keep compact captures at native resolution in either orientation. Halving
/// 1280×960 to 640×480 can push a dense grid below `MIN_UNIT_PX`. Larger
/// frames can exhaust `MAX_ROW_HITS`, so target a 1024 px long side for those.
const NATIVE_LONG_SIDE: usize = 1280;
const NATIVE_SHORT_SIDE: usize = 1024;
const DOWNSAMPLED_LONG_SIDE: usize = 1024;
const MAX_CLUSTERS: usize = 4096;
/// Hits after which an anchor cluster stops accepting more (its center is already well averaged).
const SATURATED_HITS: f64 = 24.0;

/// All grid sizes, v1 and v2 (a size identifies the codec version).
fn grid_sizes() -> Vec<usize> {
    let mut v: Vec<usize> = TIERS.iter().map(|t| t.grid).collect();
    v.extend_from_slice(&V1_GRID);
    v.sort_unstable();
    v.dedup();
    v
}

/// `Math.round`: half rounds toward +∞.
fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

/// `Math.hypot(a, b)` as V8 computes it (values scaled by the larger magnitude, Kahan-summed squares), so
/// threshold comparisons on distances round exactly as in the reference.
fn js_hypot(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return if a.is_infinite() || b.is_infinite() {
            f64::INFINITY
        } else {
            f64::NAN
        };
    }
    let aa = a.abs();
    let ab = b.abs();
    let max = aa.max(ab);
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for v in [aa, ab] {
        let n = v / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// Whether `img`'s buffer covers its dimensions at its stride.
fn image_fits(img: &RgbaImage<'_>) -> bool {
    let (w, h) = (img.width, img.height);
    if w == 0 || h == 0 {
        return true;
    }
    img.stride >= w * 4 && img.data.len() >= (h - 1) * img.stride + w * 4
}

/// Linear luma of an RGBA image into `out` (resized to width × height). `false` (and `out` untouched) when the
/// buffer is shorter than its dimensions and stride imply.
pub fn linear_luma_into(img: &RgbaImage<'_>, out: &mut Vec<f32>) -> bool {
    if !image_fits(img) {
        return false;
    }
    let (w, h) = (img.width, img.height);
    out.resize(w * h, 0.0);
    if w == 0 {
        return true;
    }
    let t = srgb_to_linear_8();
    par_rows(out, w, 1, parts_for(h, 64), |y0, rows| {
        for (i, dst) in rows.chunks_exact_mut(w).enumerate() {
            let y = y0 + i;
            let row = &img.data[y * img.stride..y * img.stride + w * 4];
            for (o, p) in dst.iter_mut().zip(row.chunks_exact(4)) {
                *o = (0.2126 * t[p[0] as usize] as f64
                    + 0.7152 * t[p[1] as usize] as f64
                    + 0.0722 * t[p[2] as usize] as f64) as f32;
            }
        }
    });
    true
}

/// Linear luma of an RGBA image (honours `stride`). `None` when the buffer is shorter than its dimensions imply.
pub fn linear_luma(img: &RgbaImage<'_>) -> Option<LumaPlane> {
    let mut data = Vec::new();
    linear_luma_into(img, &mut data).then_some(LumaPlane {
        width: img.width,
        height: img.height,
        data,
    })
}

/// Bilinear luma sample at continuous pixel coordinates (pixel i spans [i, i + 1]). NaN outside, or when the plane's
/// buffer is shorter than its dimensions.
pub fn sample_luma(l: &LumaPlane, u: f64, v: f64) -> f64 {
    let wf = l.width as f64;
    let hf = l.height as f64;
    let x = u - 0.5;
    let y = v - 0.5;
    if !(x >= 0.0 && y >= 0.0 && x <= wf - 1.0 && y <= hf - 1.0)
        || l.data.len() < l.width * l.height
    {
        return f64::NAN;
    }
    let x0 = (x.floor() as usize).min(l.width.saturating_sub(2));
    let y0 = (y.floor() as usize).min(l.height.saturating_sub(2));
    let fx = x - x0 as f64;
    let fy = y - y0 as f64;
    let w = l.width;
    let i = y0 * w + x0;
    let d = &l.data;
    let x1 = if l.width > 1 { 1 } else { 0 };
    let y1 = if l.height > 1 { w } else { 0 };
    let a = d[i] as f64;
    let b = d[i + x1] as f64;
    let c = d[i + y1] as f64;
    let e = d[i + y1 + x1] as f64;
    a + (b - a) * fx + (c - a) * fy + (a - b - c + e) * fx * fy
}

/// Run-length encoding of a binary line.
struct Runs {
    start: Vec<i32>,
    len: Vec<i32>,
    val: Vec<u8>,
    count: usize,
}

impl Runs {
    fn new(cap: usize) -> Self {
        Self {
            start: vec![0; cap],
            len: vec![0; cap],
            val: vec![0; cap],
            count: 0,
        }
    }

    /// Encodes `n` samples `bin[offset + i * stride]`.
    fn encode(&mut self, bin: &[u8], offset: usize, stride: usize, n: usize) {
        if self.start.len() < n + 1 {
            self.start = vec![0; n + 1];
            self.len = vec![0; n + 1];
            self.val = vec![0; n + 1];
        }
        let mut c = 0usize;
        let mut prev: Option<u8> = None;
        for i in 0..n {
            let v = bin[offset + i * stride];
            if prev != Some(v) {
                self.start[c] = i as i32;
                self.len[c] = 1;
                self.val[c] = v;
                c += 1;
                prev = Some(v);
            } else {
                self.len[c - 1] += 1;
            }
        }
        self.count = c;
    }
}

struct Fit {
    u: f64,
    err: f64,
    sum: f64,
}

/// Fits the interior runs x_j (alternating dark, light, …, dark) to template t: x_j = t_j·u + s_j·2e, where s_j is
/// −1 for dark and +1 for light runs. `e` is the binarization erosion of dark bands (blur turns one-cell dark bands
/// into shallow dips that a local threshold cuts narrower; |2e| ≤ 0.7u). Returns the unit and the worst relative
/// residual, or `None`.
fn fit_interior(r: &Runs, first: usize, t: &[u32]) -> Option<Fit> {
    let m = t.len();
    let sign = |j: usize| if j.is_multiple_of(2) { -1.0 } else { 1.0 };
    let mut u: f64;
    let mut e2 = 0.0;
    if m == 1 {
        u = r.len[first] as f64 / t[0] as f64;
    } else {
        // Least squares in (u, 2e).
        let mut suu = 0.0;
        let mut sue = 0.0;
        let mut see = 0.0;
        let mut bu = 0.0;
        let mut be = 0.0;
        for (j, &tj) in t.iter().enumerate() {
            let tj = tj as f64;
            let sj = sign(j);
            let x = r.len[first + j] as f64;
            suu += tj * tj;
            sue += tj * sj;
            see += 1.0;
            bu += tj * x;
            be += sj * x;
        }
        let det = suu * see - sue * sue;
        if !(det > 1e-9) {
            return None;
        }
        u = (bu * see - be * sue) / det;
        e2 = (suu * be - sue * bu) / det;
        if !(u > 0.0) {
            return None;
        }
        let lim = 0.7 * u;
        if e2 > lim || e2 < -lim {
            // Clamp the erosion and refit the unit alone.
            e2 = e2.clamp(-lim, lim);
            let mut num = 0.0;
            for (j, &tj) in t.iter().enumerate() {
                num += tj as f64 * (r.len[first + j] as f64 - sign(j) * e2);
            }
            u = num / suu;
        }
    }
    if !(u > 0.0) {
        return None;
    }
    let mut max = 0.0f64;
    let mut sum = 0.0;
    for (j, &tj) in t.iter().enumerate() {
        let pred = tj as f64 * u + sign(j) * e2;
        let err = (r.len[first + j] as f64 - pred).abs() / u;
        sum += err;
        if err > max {
            max = err;
        }
    }
    Some(Fit { u, err: max, sum })
}

/// Flanking-run and dark-run checks for a candidate interior match: the light runs on either side must be at
/// least 0.45u and at most `flank_cap`·u (the shorter one), and wide dark runs must be genuinely dark (rejects
/// dim glyph areas in the data region). Mid matches use a looser cap (4u): an edge mid's outward flank
/// legitimately extends into the header strip and quiet zone, and the 2.6u cap rejected its diagonal
/// cross-checks whenever the adjacent header/data cells were light.
fn passes_guards<L: Fn(usize) -> f32>(
    r: &Runs,
    i: usize,
    last: usize,
    m: usize,
    u: f64,
    luma: L,
    white: f64,
    flank_cap: f64,
) -> bool {
    let la = r.len[i] as f64;
    let lb = r.len[last] as f64;
    if la < 0.45 * u || lb < 0.45 * u || la.min(lb) > flank_cap * u {
        return false;
    }
    // Wide dark runs must be genuinely dark (rejects dim glyph areas in the data region).
    let mut ok = true;
    let mut j = 0;
    while j < m && ok {
        let s = r.start[i + 1 + j] as usize;
        let l = r.len[i + 1 + j] as usize;
        if (l as f64) < 2.0 * u {
            j += 2;
            continue;
        }
        let mut acc = 0.0f64;
        for i in s..s + l {
            acc += luma(i) as f64;
        }
        if acc / l as f64 > 0.3 * white {
            ok = false;
        }
        j += 2;
    }
    ok
}

/// Finds anchor-interior patterns in a run-length encoded line. `luma(i)` is the line's luma at sample i (indexed
/// like the runs); it is read only along wide dark runs, so lines gathered across the image fetch it lazily.
///
/// Emits corner matches (best of the four corner templates by fit residual — exactly the v1 behaviour) and,
/// independently, mid-edge lock anchor matches (the [1, 2, 1] template, ADR-0025). The two classifications
/// deliberately never compete: the mid interior [1, 2, 1] is an exact (unit, erosion) fit of the TL [1, 4, 1]
/// template (u′ = 0.6·u) and of the BR [2, 2, 2] template (u′ = 0.75·u), and a corner fits the mid template
/// with u′ = 1.67·u — so under blur, where the fitted erosion is large, no per-row score can tell a corner
/// from a mid. The separation happens later, by fitted unit: a corner set's unit u is known from its corners,
/// and only mid hits whose fitted unit is within 1.4× of u are attached (`attach_mids`); a corner row misread
/// as a mid reports 1.67·u and is rejected there. A window can therefore emit both a corner match and a mid
/// match; the cross-checks and the unit gate sort out which one is real.
fn find_matches<L: Fn(usize) -> f32>(
    r: &Runs,
    luma: L,
    white: f64,
    max_unit: f64,
    out: &mut Vec<Match>,
) {
    let cnt = r.count;
    let mut i = 0usize;
    while i + 2 < cnt {
        if r.val[i] != 1 {
            i += 1;
            continue;
        }
        for m in [1usize, 3, 5] {
            let last = i + m + 1;
            if last >= cnt {
                break;
            }
            let a = r.start[i + 1];
            let b = r.start[last];
            let span = (b - a) as f64;
            // Smallest interior total for this run count (the mid anchor's 4 cells for m = 3; 6 otherwise).
            let min_sum = if m == 3 { 4.0 } else { 6.0 };
            if span < min_sum * MIN_UNIT_PX * 0.7 || span > 6.0 * max_unit {
                continue;
            }
            let mut best: Option<usize> = None;
            let mut best_err = f64::INFINITY;
            let mut best_u = 0.0;
            for (c, t) in ANCHOR_INTERIOR_RUNS.iter().enumerate() {
                if t.len() != m {
                    continue;
                }
                let Some(f) = fit_interior(r, i + 1, t) else {
                    continue;
                };
                if f.err > MAX_RUN_ERROR || f.sum >= best_err {
                    continue;
                }
                best_err = f.sum;
                best = Some(c);
                best_u = f.u;
            }
            if let Some(corner) = best
                && best_u >= MIN_UNIT_PX
                && best_u <= max_unit
                && passes_guards(r, i, last, m, best_u, &luma, white, 2.6)
            {
                out.push(Match {
                    a,
                    b,
                    id: corner,
                    unit: best_u,
                });
            }
            if m == 3 {
                if let Some(f) = fit_interior(r, i + 1, &MID_INTERIOR_RUNS)
                    && f.err <= MAX_RUN_ERROR
                    && f.u >= MIN_UNIT_PX
                    && f.u <= max_unit
                    && passes_guards(r, i, last, m, f.u, &luma, white, 4.0)
                {
                    out.push(Match {
                        a,
                        b,
                        id: MID_ID,
                        unit: f.u,
                    });
                }
            }
        }
        i += 1;
    }
}

/// True when `v` is a finite multiple of 2⁻²⁰ below 2³⁰ in magnitude, so `v ± t` is exact for integers |t| < 2³⁰.
#[inline]
fn on_grid(v: f64) -> bool {
    const SCALE: f64 = 1048576.0; // 2²⁰
    v.abs() < 1073741824.0 && {
        let s = v * SCALE;
        s == s as i64 as f64
    }
}

/// True for the line directions −1, 0, 1 (exactly).
#[inline]
fn unit_step(d: f64) -> bool {
    d == 0.0 || d == 1.0 || d == -1.0
}

/// Scratch buffers of the line cross-checks.
struct LineScratch {
    runs: Runs,
    bin: Vec<u8>,
    /// Pixel index of every gathered sample (for the lazy luma reads).
    pix: Vec<u32>,
    matches: Vec<Match>,
}

impl LineScratch {
    fn new() -> Self {
        Self {
            runs: Runs::new(512),
            bin: vec![0; 512],
            pix: vec![0; 512],
            matches: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct LineHit {
    offset: f64,
    unit: f64,
}

/// Row-scan results of one image row. Vertical cross-checks stay in the sequential walk so the
/// row-hit budget can stop the expensive line scans; they depend only on the binary plane.
#[derive(Default)]
struct RowWork {
    matches: Vec<Match>,
}

/// Samples the binarized image along the line through (x, y) with direction (dx, dy) ∈ {(1,0), (0,1), (1,±1)},
/// one sample per step, and returns the offset (in steps from (x, y)) of the center of the matching pattern of the
/// same corner type whose interior contains (x, y). Along a diagonal, one step changes the Chebyshev distance
/// from an axis-aligned anchor's center by one pixel, so run lengths in steps compare directly with `unit`.
///
/// `bin_t` is the binary plane transposed (`[x * h + y]`): vertical lines, by far the most frequent (one per row
/// match), read it contiguously instead of striding through `bin`.
fn cross_check(
    sc: &mut LineScratch,
    bin: &[u8],
    bin_t: &[u8],
    luma: &[f32],
    w: usize,
    h: usize,
    x: f64,
    y: f64,
    dx: f64,
    dy: f64,
    unit: f64,
    id: AnchorId,
    white: f64,
    max_unit: f64,
) -> Option<LineHit> {
    let span = (9.0 * unit).ceil();
    if !(0.0..1e9).contains(&span) {
        return None;
    }
    let span_i = span as i64;
    let len = (2 * span_i + 1) as usize;
    if sc.bin.len() < len {
        sc.bin = vec![0; len];
        sc.pix = vec![0; len];
    }
    let mut first: Option<usize> = None;
    let mut count = 0usize;
    let vertical = dx == 0.0 && dy == 1.0;
    // `floor(x + d·t)` for integer steps t is `floor(x) + d·t` whenever the sum is exact: x on a 2⁻²⁰ grid and
    // small, d ∈ {−1, 0, 1} (the line directions used here). That path needs no `floor` call per sample
    // (a libm call on targets without a rounding instruction); anything else takes the literal route.
    let exact = on_grid(x) && on_grid(y) && unit_step(dx) && unit_step(dy);
    let (ix, iy, dxi, dyi) = if exact {
        (x.floor() as i64, y.floor() as i64, dx as i64, dy as i64)
    } else {
        (0, 0, 0, 0)
    };
    let (wi, hi) = (w as i64, h as i64);
    for i in 0..len {
        let t = i as i64 - span_i;
        let (px, py) = if exact {
            (ix + dxi * t, iy + dyi * t)
        } else {
            let tf = t as f64;
            let px = (x + dx * tf).floor();
            let py = (y + dy * tf).floor();
            if !(px >= 0.0 && py >= 0.0 && px < w as f64 && py < h as f64) {
                (-1, -1)
            } else {
                (px as i64, py as i64)
            }
        };
        if !(px >= 0 && py >= 0 && px < wi && py < hi) {
            if first.is_some() {
                break;
            }
            continue;
        }
        if first.is_none() {
            first = Some(i);
        }
        let (px, py) = (px as usize, py as usize);
        let idx = py * w + px;
        sc.bin[count] = if vertical {
            bin_t[px * h + py]
        } else {
            bin[idx]
        };
        sc.pix[count] = idx as u32;
        count += 1;
    }
    let first = first?;
    if count < 8 {
        return None;
    }
    sc.runs.encode(&sc.bin, 0, 1, count);
    sc.matches.clear();
    let pix = &sc.pix[..count];
    find_matches(
        &sc.runs,
        |i| luma[pix[i] as usize],
        white,
        max_unit,
        &mut sc.matches,
    );
    let mut best: Option<Match> = None;
    let mut best_d = f64::INFINITY;
    let rel = span - first as f64 + 0.5;
    for m in &sc.matches {
        if m.id != id || rel < m.a as f64 || rel > m.b as f64 {
            continue;
        }
        if m.unit < unit / 1.8 || m.unit > unit * 1.8 {
            continue;
        }
        let d = ((m.a + m.b) as f64 / 2.0 - rel).abs();
        if d < best_d {
            best_d = d;
            best = Some(*m);
        }
    }
    let best = best?;
    if best_d > 1.5 * best.unit {
        return None;
    }
    Some(LineHit {
        offset: (best.a + best.b) as f64 / 2.0 - rel,
        unit: best.unit,
    })
}

/// Use native resolution inside the detection bounds. Outside them, keep
/// both sides above the detector's 32 px minimum when choosing a box filter.
fn detect_factor(w: usize, h: usize) -> usize {
    let long = w.max(h);
    if long <= NATIVE_LONG_SIDE && w.min(h) <= NATIVE_SHORT_SIDE {
        return 1;
    }
    let mut f = long.div_ceil(DOWNSAMPLED_LONG_SIDE);
    while f > 1 && (w / f < 32 || h / f < 32) {
        f -= 1;
    }
    if w / f < 32 || h / f < 32 { 1 } else { f }
}

#[test]
fn detection_scale_preserves_detail_and_bounds_large_frames_in_both_orientations() {
    for (w, h, factor) in [
        (1280, 720, 1),
        (1280, 960, 1),
        (1280, 1024, 1),
        (1200, 1200, 2),
        (1440, 810, 2),
        (1920, 1080, 2),
        (3840, 2160, 4),
        (1920, 32, 1),
    ] {
        assert_eq!(detect_factor(w, h), factor, "{w}×{h}");
        assert_eq!(detect_factor(h, w), factor, "{h}×{w}");
    }
}

/// Box-average `src` by `f` into `out` (width/f × height/f). Remainder rows and columns are dropped.
fn box_downsample_luma(src: &[f32], w: usize, h: usize, f: usize, out: &mut Vec<f32>) {
    let sw = w / f;
    let sh = h / f;
    out.resize(sw * sh, 0.0);
    let area = (f * f) as f32;
    for y in 0..sh {
        let y0 = y * f;
        for x in 0..sw {
            let mut acc = 0.0f32;
            let x0 = x * f;
            for dy in 0..f {
                let row = (y0 + dy) * w + x0;
                acc += src[row..row + f].iter().sum::<f32>();
            }
            out[y * sw + x] = acc / area;
        }
    }
}

/// Map corner positions found on a plane downsampled by `scale` back to full-resolution pixels.
fn scale_corner_sets(sets: &mut [CornerSet], scale: f64) {
    for set in sets {
        for p in &mut set.points {
            p[0] *= scale;
            p[1] *= scale;
        }
        set.unit *= scale;
        for mid in &mut set.mids {
            if let Some(p) = mid.as_mut() {
                p[0] *= scale;
                p[1] *= scale;
            }
        }
        if let Some(err) = set.tag_corner_error_px.as_mut() {
            *err *= scale;
        }
    }
}

/// The anchor detector. Keeps its working buffers between frames; `luma` is the luma plane of the most recent
/// `detect` call (its buffer is reused by the next call).
pub struct GridDetector {
    bin_buf: Vec<u8>,
    /// `bin_buf` transposed (`[x * h + y]`), for the vertical line scans.
    bin_t: Vec<u8>,
    integral: Vec<f64>,
    line: LineScratch,
    /// Reused box-downsample of the luma plane when detection runs below full resolution.
    detect_luma: Vec<f32>,
    /// Luma plane of the most recent `detect` call. Always the full-resolution plane, including when
    /// anchors were found on `detect_luma`.
    pub luma: Option<LumaPlane>,
    /// Mid-edge anchor clusters of the most recent `detect` call (the tag path's attachment pool).
    mid_clusters: Vec<AnchorCluster>,
}

impl Default for GridDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl GridDetector {
    pub fn new() -> Self {
        Self {
            bin_buf: Vec::new(),
            bin_t: Vec::new(),
            integral: Vec::new(),
            line: LineScratch::new(),
            detect_luma: Vec::new(),
            luma: None,
            mid_clusters: Vec::new(),
        }
    }

    /// Mid-edge anchor clusters of the most recent `detect` call (empty before any call).
    pub fn mid_clusters(&self) -> &[AnchorCluster] {
        &self.mid_clusters
    }

    /// Candidate corner sets of `img`, best first (at most three). Empty when the image is smaller than 32 × 32, its
    /// buffer is short, it has no white level, or no anchors are found.
    ///
    /// For large frames, detect on a box-downsampled plane and scale the corner positions back.
    /// `luma` is always the full-resolution plane, so refinement and sampling keep the camera's pixels.
    pub fn detect(&mut self, img: &RgbaImage<'_>) -> Vec<CornerSet> {
        let w = img.width;
        let h = img.height;
        if !(w >= 32 && h >= 32) || !image_fits(img) {
            return Vec::new();
        }
        let mut data = self.luma.take().map(|l| l.data).unwrap_or_default();
        if !linear_luma_into(img, &mut data) {
            return Vec::new();
        }
        let f = detect_factor(w, h);
        if f == 1 {
            self.install_plane(w, h, data);
            let white = white_level(&self.luma.as_ref().expect("plane").data);
            if !(white > 0.05) {
                return Vec::new();
            }
            return self.scan_radii(white);
        }
        let (sw, sh) = (w / f, h / f);
        let mut small = std::mem::take(&mut self.detect_luma);
        box_downsample_luma(&data, w, h, f, &mut small);
        self.install_plane(sw, sh, small);
        let white = white_level(&self.luma.as_ref().expect("plane").data);
        let mut sets = if white > 0.05 {
            self.scan_radii(white)
        } else {
            self.mid_clusters.clear();
            Vec::new()
        };
        let scale = f as f64;
        scale_corner_sets(&mut sets, scale);
        for c in &mut self.mid_clusters {
            c.x *= scale;
            c.y *= scale;
            c.unit *= scale;
        }
        self.detect_luma = self.luma.take().map(|l| l.data).unwrap_or_default();
        self.install_plane(w, h, data);
        sets
    }

    fn install_plane(&mut self, w: usize, h: usize, data: Vec<f32>) {
        let n = w * h;
        if self.bin_buf.len() != n {
            self.bin_buf.resize(n, 0);
        }
        if self.bin_t.len() != n {
            self.bin_t.resize(n, 0);
        }
        let integral_len = (w + 1) * (h + 1);
        if self.integral.len() != integral_len {
            self.integral.resize(integral_len, 0.0);
        }
        self.luma = Some(LumaPlane {
            width: w,
            height: h,
            data,
        });
    }

    /// Binarization windows, smallest first, then the row scan. Returns the first radius that finds a set.
    fn scan_radii(&mut self, white: f64) -> Vec<CornerSet> {
        let Some(luma) = self.luma.as_ref() else {
            return Vec::new();
        };
        let min_side = luma.width.min(luma.height) as f64;
        let mut radii: Vec<usize> = Vec::new();
        for d in BIN_WINDOW_DIVISORS {
            let r = js_round(min_side / d).max(4.0) as usize;
            if !radii.contains(&r) {
                radii.push(r);
            }
        }
        self.integrate();
        // Binarization window radii, smallest first: a window about two cells wide keeps the anchors' one-cell
        // dark band dark under heavy blur; the wider window serves large codes whose cells exceed the small window.
        for radius in radii {
            self.binarize(radius, white);
            self.transpose_bin();
            let sets = self.scan(white);
            if !sets.is_empty() {
                return sets;
            }
        }
        Vec::new()
    }

    fn scan(&mut self, white: f64) -> Vec<CornerSet> {
        let Some(luma) = self.luma.as_ref() else {
            return Vec::new();
        };
        let w = luma.width;
        let h = luma.height;
        let ld = &luma.data[..];
        let bin = &self.bin_buf[..];
        let bin_t = &self.bin_t[..];
        let max_unit = w.max(h) as f64 / 80.0;
        // Pattern matches depend only on the row, so they are computed for every row first (split across the
        // worker threads). The vertical cross-check is the expensive step and stays in the sequential walk,
        // which stops at the row-hit budget and skips anchors that are already saturated.
        let mut work: Vec<RowWork> = (0..h).map(|_| RowWork::default()).collect();
        let parts = parts_for(h, 32);
        par_rows(&mut work, 1, 1, parts, |y0, rows| {
            let mut runs = Runs::new(w + 1);
            for (i, rw) in rows.iter_mut().enumerate() {
                let y = y0 + i;
                runs.encode(bin, y * w, 1, w);
                let row_luma = &ld[y * w..y * w + w];
                find_matches(&runs, |i| row_luma[i], white, max_unit, &mut rw.matches);
            }
        });
        let mut clusters: Vec<Cluster> = Vec::new();
        let mut mid_clusters: Vec<Cluster> = Vec::new();
        let mut processed = 0usize;
        let line = &mut self.line;
        let mut y = 0usize;
        while y < h && processed < MAX_ROW_HITS {
            let rw = &work[y];
            for m in &rw.matches {
                processed += 1;
                if processed > MAX_ROW_HITS {
                    break;
                }
                let cx = (m.a + m.b) as f64 / 2.0;
                let yc = y as f64 + 0.5;
                let is_mid = m.id == MID_ID;
                // Skip rows through an anchor that is already well established (saves the cross-checks).
                if near_saturated(if is_mid { &mid_clusters } else { &clusters }, m.id, cx, yc) {
                    continue;
                }
                let Some(v) = cross_check(
                    line, bin, bin_t, ld, w, h, cx, yc, 0.0, 1.0, m.unit, m.id, white, max_unit,
                ) else {
                    continue;
                };
                let cy = yc + v.offset;
                let Some(h2) = cross_check(
                    line, bin, bin_t, ld, w, h, cx, cy, 1.0, 0.0, m.unit, m.id, white, max_unit,
                ) else {
                    continue;
                };
                let fx = cx + h2.offset;
                // Both diagonals through the center: along any line through the center of concentric squares the run
                // ratios hold, while glyph data almost never repeats the pattern in all four directions.
                if cross_check(
                    line, bin, bin_t, ld, w, h, fx, cy, 1.0, 1.0, m.unit, m.id, white, max_unit,
                )
                .is_none()
                {
                    continue;
                }
                if cross_check(
                    line, bin, bin_t, ld, w, h, fx, cy, 1.0, -1.0, m.unit, m.id, white, max_unit,
                )
                .is_none()
                {
                    continue;
                }
                add_hit(
                    if is_mid {
                        &mut mid_clusters
                    } else {
                        &mut clusters
                    },
                    m.id,
                    fx,
                    cy,
                    (m.unit + v.unit + h2.unit) / 3.0,
                );
            }
            y += 1;
        }
        self.mid_clusters = mid_clusters
            .iter()
            .map(|c| AnchorCluster {
                x: c.sx / c.w,
                y: c.sy / c.w,
                unit: c.su / c.w,
                w: c.w,
            })
            .collect();
        select_corner_sets(&clusters, &mid_clusters)
    }

    /// `bin_t = bin_bufᵀ`, in 64 × 64 tiles.
    fn transpose_bin(&mut self) {
        let Some(l) = self.luma.as_ref() else {
            return;
        };
        let (w, h) = (l.width, l.height);
        let (bin, bin_t) = (&self.bin_buf[..w * h], &mut self.bin_t[..w * h]);
        const T: usize = 64;
        for y0 in (0..h).step_by(T) {
            let y1 = h.min(y0 + T);
            for x0 in (0..w).step_by(T) {
                let x1 = w.min(x0 + T);
                for y in y0..y1 {
                    let row = &bin[y * w + x0..y * w + x1];
                    for (x, &v) in (x0..x1).zip(row) {
                        bin_t[x * h + y] = v;
                    }
                }
            }
        }
    }

    /// Summed-area table of the luma plane.
    fn integrate(&mut self) {
        let Some(l) = self.luma.as_ref() else {
            return;
        };
        let w = l.width;
        let h = l.height;
        let d = &l.data;
        let s = &mut self.integral;
        let w1 = w + 1;
        for v in s.iter_mut().take(w1) {
            *v = 0.0;
        }
        for y in 1..=h {
            let mut row = 0.0f64;
            s[y * w1] = 0.0;
            for x in 1..=w {
                row += d[(y - 1) * w + x - 1] as f64;
                s[y * w1 + x] = s[(y - 1) * w1 + x] + row;
            }
        }
    }

    /// Binarizes luma against the local mean over a (2R+1)² window, with an absolute floor relative to the white
    /// level (uniform dark areas stay dark) and a small bias below the mean (uniform light areas stay light under
    /// noise).
    fn binarize(&mut self, r: usize, white: f64) {
        let Some(l) = self.luma.as_ref() else {
            return;
        };
        let w = l.width;
        let h = l.height;
        let d = &l.data;
        let s = &self.integral;
        let bin = &mut self.bin_buf;
        let w1 = w + 1;
        let floor = 0.12 * white;
        let bias = 0.04 * white;
        if w == 0 {
            return;
        }
        par_rows(&mut bin[..w * h], w, 1, parts_for(h, 64), |ys, rows| {
            for (i, brow) in rows.chunks_exact_mut(w).enumerate() {
                let y = ys + i;
                let y0 = y.saturating_sub(r);
                let y1 = h.min(y + r + 1);
                for (x, b) in brow.iter_mut().enumerate() {
                    let x0 = x.saturating_sub(r);
                    let x1 = w.min(x + r + 1);
                    let sum = s[y1 * w1 + x1] - s[y0 * w1 + x1] - s[y1 * w1 + x0] + s[y0 * w1 + x0];
                    let mean = sum / ((x1 - x0) * (y1 - y0)) as f64;
                    let v = d[y * w + x] as f64;
                    *b = u8::from(v > mean - bias && v > floor);
                }
            }
        });
    }
}

/// Image white level: 99.5th percentile of luma (subsampled).
fn white_level(d: &[f32]) -> f64 {
    let mut hist = [0u32; 1024];
    let mut total = 0u64;
    for &v in d.iter().step_by(3) {
        let b = ((v as f64 * 1023.0).floor()).clamp(0.0, 1023.0) as usize;
        hist[b] += 1;
        total += 1;
    }
    let mut acc = 0u64;
    for b in (0..1024).rev() {
        acc += hist[b] as u64;
        if acc as f64 >= total as f64 * 0.005 {
            return b as f64 / 1023.0;
        }
    }
    1.0
}

/// True when a cluster of this corner near (x, y) already holds enough hits to be certain.
fn near_saturated(clusters: &[Cluster], id: AnchorId, x: f64, y: f64) -> bool {
    for c in clusters {
        if c.id != id || c.w < SATURATED_HITS {
            continue;
        }
        let cu = c.su / c.w;
        let dx = c.sx / c.w - x;
        let dy = c.sy / c.w - y;
        if dx * dx + dy * dy <= 4.0 * cu * cu {
            return true;
        }
    }
    false
}

fn add_hit(clusters: &mut Vec<Cluster>, id: AnchorId, x: f64, y: f64, u: f64) {
    for c in clusters.iter_mut() {
        if c.id != id {
            continue;
        }
        let cu = c.su / c.w;
        let dx = c.sx / c.w - x;
        let dy = c.sy / c.w - y;
        if dx * dx + dy * dy <= (2.0 * cu) * (2.0 * cu) {
            c.sx += x;
            c.sy += y;
            c.su += u;
            c.w += 1.0;
            return;
        }
    }
    if clusters.len() < MAX_CLUSTERS {
        clusters.push(Cluster {
            id,
            sx: x,
            sy: y,
            su: u,
            w: 1.0,
        });
    }
}

fn cross(o: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

/// `Math.sign` as a small integer; `None` for NaN (which never equals anything, so such a set is rejected).
fn sign(v: f64) -> Option<i8> {
    if v.is_nan() {
        None
    } else if v > 0.0 {
        Some(1)
    } else if v < 0.0 {
        Some(-1)
    } else {
        Some(0)
    }
}

/// Mid-edge lock anchors at the predicted edge midpoints of a corner set (top, right, bottom, left). A mid
/// cluster is attached only when its fitted unit agrees with the corner set's unit: a corner row misread as a
/// mid reports 1.67× the true unit, and a mid row misread as a corner reports 0.6× — both are rejected by the
/// 1.4× gate, while a true mid reports the true unit. Position alone cannot do this (see `find_matches`).
///
/// The predicted positions come from projecting the true mid centers through the four-corner homography, not
/// from averaging adjacent corners: under perspective the image of an edge midpoint is not the midpoint of the
/// edge's image (off by 1–1.5 cells at the capture angles used here), which left the 2-cell attachment gate
/// marginal. Corner averaging is the fallback if the homography is degenerate.
fn attach_mids(
    points: &[[f64; 2]; 4],
    unit: f64,
    mid_clusters: &[Cluster],
) -> [Option<[f64; 2]>; 4] {
    let mut sides = [0.0f64; 4];
    for (i, s) in sides.iter_mut().enumerate() {
        let p = points[i];
        let q = points[(i + 1) % 4];
        *s = js_hypot(q[0] - p[0], q[1] - p[1]);
    }
    let n_est = sides.iter().sum::<f64>() / 4.0 / unit + ANCHOR_CELLS as f64;
    let sizes = grid_sizes();
    let n = *sizes
        .iter()
        .min_by(|a, b| {
            ((**a as f64 - n_est).abs())
                .partial_cmp(&(**b as f64 - n_est).abs())
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(&sizes[0]);
    let h = if (n_est - n as f64).abs() <= 4.0 {
        homography_from_4(&anchor_center_points(n), points)
    } else {
        None
    };
    let predicted: [[f64; 2]; 4] = match h {
        Some(h) => mid_center_points(n).map(|[x, y]| project(&h, x, y)),
        None => std::array::from_fn(|e| {
            let a = points[e];
            let b = points[(e + 1) % 4];
            [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0]
        }),
    };
    predicted.map(|[px, py]| {
        let mut best: Option<&Cluster> = None;
        let mut best_d = f64::INFINITY;
        for c in mid_clusters {
            if c.w < 2.0 {
                continue;
            }
            let cu = c.su / c.w;
            if cu < unit / 1.4 || cu > unit * 1.4 {
                continue;
            }
            let d = js_hypot(c.sx / c.w - px, c.sy / c.w - py);
            if d < best_d {
                best_d = d;
                best = Some(c);
            }
        }
        let Some(best) = best else {
            return None;
        };
        if best_d > 2.0 * unit {
            return None;
        }
        Some([best.sx / best.w, best.sy / best.w])
    })
}

/// Mid-edge anchor attachment over public [`AnchorCluster`]s (the tag path's view of the detector's mid
/// clusters). Mirrors `attachMids` in `packages/core/src/facet/detect.ts`.
pub fn attach_mids_from(
    points: &[[f64; 2]; 4],
    unit: f64,
    mids: &[AnchorCluster],
) -> [Option<[f64; 2]>; 4] {
    let clusters: Vec<Cluster> = mids
        .iter()
        .map(|c| Cluster {
            id: MID_ID,
            sx: c.x * c.w,
            sy: c.y * c.w,
            su: c.unit * c.w,
            w: c.w,
        })
        .collect();
    attach_mids(points, unit, &clusters)
}

fn select_corner_sets(clusters: &[Cluster], mid_clusters: &[Cluster]) -> Vec<CornerSet> {
    let mut per: [Vec<Cluster>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for c in clusters {
        if c.w >= 2.0 {
            per[c.id % 4].push(*c);
        }
    }
    for p in per.iter_mut() {
        // Stable, descending by hit count (JavaScript's sort is stable).
        p.sort_by(|a, b| b.w.partial_cmp(&a.w).unwrap_or(std::cmp::Ordering::Equal));
        p.truncate(3);
    }
    let sizes = grid_sizes();
    let (Some(&smallest), Some(&largest)) = (sizes.first(), sizes.last()) else {
        return Vec::new();
    };
    let min_side = (smallest - ANCHOR_CELLS) as f64;
    let max_side = (largest - ANCHOR_CELLS) as f64;
    let mut out: Vec<CornerSet> = Vec::new();
    if !per.iter().any(Vec::is_empty) {
        for a in &per[0] {
            for b in &per[1] {
                for c in &per[2] {
                    for d in &per[3] {
                        let cs = [a, b, c, d];
                        let pts: [[f64; 2]; 4] = [
                            [a.sx / a.w, a.sy / a.w],
                            [b.sx / b.w, b.sy / b.w],
                            [c.sx / c.w, c.sy / c.w],
                            [d.sx / d.w, d.sy / d.w],
                        ];
                        let units = [a.su / a.w, b.su / b.w, c.su / c.w, d.su / d.w];
                        let umin = units.iter().copied().fold(f64::INFINITY, f64::min);
                        let umax = units.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                        if umax > 1.8 * umin {
                            continue;
                        }
                        let u = units.iter().sum::<f64>() / 4.0;
                        let mut sides = [0.0f64; 4];
                        for (i, s) in sides.iter_mut().enumerate() {
                            let p = pts[i];
                            let q = pts[(i + 1) % 4];
                            *s = js_hypot(q[0] - p[0], q[1] - p[1]);
                        }
                        let mean = sides.iter().sum::<f64>() / 4.0;
                        if sides.iter().any(|&s| s < 0.6 * mean || s > 1.6 * mean) {
                            continue;
                        }
                        if mean / u < 0.6 * min_side || mean / u > 1.5 * max_side {
                            continue;
                        }
                        let signs: [Option<i8>; 4] = std::array::from_fn(|i| {
                            sign(cross(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]))
                        });
                        if signs
                            .iter()
                            .any(|&s| s.is_none() || s == Some(0) || s != signs[0])
                        {
                            continue;
                        }
                        out.push(CornerSet {
                            points: pts,
                            unit: u,
                            score: cs.iter().map(|k| k.w).sum(),
                            mids: attach_mids(&pts, u, mid_clusters),
                            version: 0,
                            tag_code: 0,
                            tag_corner_error_px: None,
                        });
                    }
                }
            }
        }
    }
    if out.is_empty() {
        // No complete corner set (a corner degraded or occluded): bound the frame from the four mid-edge lock
        // anchors alone. The mids are identical, so the rotation is unknown — all four rotations are returned
        // and the header CRC disambiguates them downstream.
        for set in mid_only_sets(mid_clusters) {
            out.push(set);
        }
    }
    // Rank squarest first, then by hit count (Phase 2 dual-code): a true code is a square up to perspective
    // foreshortening, while a phantom cross-set borrows corners from two codes — one side spans ~2 code widths
    // and another ~1, so its sides deviate ≥ ~0.4 from their mean. Score alone cannot separate them (a phantom
    // reuses the true corners' clusters, so it scores the same), and with the list capped at 4 the second true
    // code was crowded out by phantoms. The receiver's CRC-continue still rejects any phantom that survives.
    out.sort_by(|x, y| {
        side_deviation(&x.points)
            .partial_cmp(&side_deviation(&y.points))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                y.score
                    .partial_cmp(&x.score)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    out.truncate(4);
    out
}

/// Largest relative deviation of a corner set's four sides from their mean (0 for a perfect square).
fn side_deviation(points: &[[f64; 2]; 4]) -> f64 {
    let mut sides = [0.0f64; 4];
    for (i, s) in sides.iter_mut().enumerate() {
        let p = points[i];
        let q = points[(i + 1) % 4];
        *s = js_hypot(q[0] - p[0], q[1] - p[1]);
    }
    let mean = sides.iter().sum::<f64>() / 4.0;
    if mean > 0.0 {
        sides
            .iter()
            .map(|&s| (s - mean).abs() / mean)
            .fold(0.0f64, f64::max)
    } else {
        f64::INFINITY
    }
}

/// Corner sets derived from the four mid-edge lock anchors (ADR-0025). The mids sit at (N/2, 5), (N−5, N/2),
/// (N/2, N−5), (5, N/2), so opposite mids are (N−10)·u apart and adjacent mids form a square of side
/// (N−10)·u/√2. Corners are the square's vertices scaled out to the (N−8)·u anchor spacing.
///
/// Mid clusters are tried in unit groups first: corner rows misread as mids form clusters at the corner
/// positions with fitted unit 1.67× the true unit, and those fail the grid-size snap below (a corner square
/// snaps to no valid N at that unit), while the true-mid group snaps exactly. Without grouping, a misfit
/// cluster could displace a true mid from the top four and the square check would fail on the mixed set.
fn mid_only_sets(mid_clusters: &[Cluster]) -> Vec<CornerSet> {
    let mut clusters: Vec<Cluster> = mid_clusters
        .iter()
        .copied()
        .filter(|c| c.w >= 2.0)
        .collect();
    // Stable, ascending by fitted unit (JavaScript's sort is stable).
    clusters.sort_by(|a, b| {
        (a.su / a.w)
            .partial_cmp(&(b.su / b.w))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut groups: Vec<Vec<Cluster>> = Vec::new();
    for c in clusters {
        let u = c.su / c.w;
        let gu = groups
            .last()
            .and_then(|g: &Vec<Cluster>| g.first())
            .map(|g| g.su / g.w)
            .unwrap_or(0.0);
        if let Some(g) = groups.last_mut()
            && u < gu * 1.25
        {
            g.push(c);
        } else {
            groups.push(vec![c]);
        }
    }
    for g in &groups {
        let sets = mid_only_sets_for_group(g);
        if !sets.is_empty() {
            return sets;
        }
    }
    Vec::new()
}

fn mid_only_sets_for_group(mid_clusters: &[Cluster]) -> Vec<CornerSet> {
    let mut mids: Vec<Cluster> = mid_clusters.to_vec();
    mids.sort_by(|a, b| b.w.partial_cmp(&a.w).unwrap_or(std::cmp::Ordering::Equal));
    mids.truncate(4);
    if mids.len() < 4 {
        return Vec::new();
    }
    let pts: [[f64; 2]; 4] =
        std::array::from_fn(|i| [mids[i].sx / mids[i].w, mids[i].sy / mids[i].w]);
    let units: [f64; 4] = std::array::from_fn(|i| mids[i].su / mids[i].w);
    let umin = units.iter().copied().fold(f64::INFINITY, f64::min);
    let umax = units.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if umax > 1.8 * umin {
        return Vec::new();
    }
    let u = units.iter().sum::<f64>() / 4.0;
    let cx = pts.iter().map(|p| p[0]).sum::<f64>() / 4.0;
    let cy = pts.iter().map(|p| p[1]).sum::<f64>() / 4.0;
    // Distances from the centroid must agree (a square), and the cyclic order must be a square.
    let dc: [f64; 4] = std::array::from_fn(|i| js_hypot(pts[i][0] - cx, pts[i][1] - cy));
    let d_mean = dc.iter().sum::<f64>() / 4.0;
    if dc.iter().any(|&d| (d - d_mean).abs() > 0.15 * d_mean) {
        return Vec::new();
    }
    let mut order: [usize; 4] = [0, 1, 2, 3];
    order.sort_by(|&a, &b| {
        (pts[a][1] - cy)
            .atan2(pts[a][0] - cx)
            .partial_cmp(&(pts[b][1] - cy).atan2(pts[b][0] - cx))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let cyc: [[f64; 2]; 4] = std::array::from_fn(|i| pts[order[i]]);
    let mut sides = [0.0f64; 4];
    for (i, s) in sides.iter_mut().enumerate() {
        let p = cyc[i];
        let q = cyc[(i + 1) % 4];
        *s = js_hypot(q[0] - p[0], q[1] - p[1]);
    }
    let s_mean = sides.iter().sum::<f64>() / 4.0;
    if sides.iter().any(|&s| (s - s_mean).abs() > 0.15 * s_mean) {
        return Vec::new();
    }
    // Opposite mids are (N−10)·u apart; the mean of the two diagonals is robust to mild perspective, which
    // stretches one diagonal and shrinks the other. Snap N to a known grid size.
    let diag = |i: usize, j: usize| js_hypot(cyc[j][0] - cyc[i][0], cyc[j][1] - cyc[i][1]);
    let opp = (diag(0, 2) + diag(1, 3)) / 2.0;
    let n_est = opp / u + 10.0;
    let sizes = grid_sizes();
    let n = *sizes
        .iter()
        .min_by(|a, b| {
            ((**a as f64 - n_est).abs())
                .partial_cmp(&(**b as f64 - n_est).abs())
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(&sizes[0]);
    if (n_est - n as f64).abs() > 2.0 {
        return Vec::new();
    }
    let score = mids.iter().map(|c| c.w).sum::<f64>();
    let mut out: Vec<CornerSet> = Vec::new();
    for r in 0..4 {
        let top = cyc[r];
        let right = cyc[(r + 1) % 4];
        let bottom = cyc[(r + 2) % 4];
        let left = cyc[(r + 3) % 4];
        // Half-vectors from the centroid to the right/bottom mids, scaled from the (N−10)·u mid spacing to the
        // (N−8)·u corner-anchor spacing.
        let k = (n - 8) as f64 / (n - 10) as f64;
        let dx = [
            ((right[0] - left[0]) / 2.0) * k,
            ((right[1] - left[1]) / 2.0) * k,
        ];
        let dy = [
            ((bottom[0] - top[0]) / 2.0) * k,
            ((bottom[1] - top[1]) / 2.0) * k,
        ];
        let corners: [[f64; 2]; 4] = [
            [cx - dx[0] - dy[0], cy - dx[1] - dy[1]],
            [cx + dx[0] - dy[0], cy + dx[1] - dy[1]],
            [cx + dx[0] + dy[0], cy + dx[1] + dy[1]],
            [cx - dx[0] + dy[0], cy - dx[1] + dy[1]],
        ];
        out.push(CornerSet {
            points: corners,
            unit: u,
            score,
            mids: [Some(top), Some(right), Some(bottom), Some(left)],
            version: 0,
            tag_code: 0,
            tag_corner_error_px: None,
        });
    }
    out
}

/// Grid sizes to try for a corner set, most plausible first.
pub fn grid_sizes_for(set: &CornerSet) -> Vec<usize> {
    let p = &set.points;
    let mut sum = 0.0;
    for i in 0..4 {
        let a = p[i];
        let b = p[(i + 1) % 4];
        sum += js_hypot(b[0] - a[0], b[1] - a[1]);
    }
    let cells = sum / 4.0 / set.unit + ANCHOR_CELLS as f64;
    let mut sizes = grid_sizes();
    sizes.sort_by(|&a, &b| {
        let da = (a as f64 - cells).abs();
        let db = (b as f64 - cells).abs();
        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
    });
    sizes
}

/// Anchor centers in grid units for an N-cell grid (TL, TR, BR, BL).
pub fn anchor_center_points(n: usize) -> [[f64; 2]; 4] {
    let h = ANCHOR_CELLS as f64 / 2.0;
    let nf = n as f64;
    [[h, h], [nf - h, h], [nf - h, nf - h], [h, nf - h]]
}

/// Homography for an N-cell grid from a corner set, refined on the anchors' band edges. `None` if degenerate.
/// On v2/v3 frames the fit uses the four corners plus every attached mid-edge lock anchor (least squares over
/// eight points), so each edge's position is measured directly; on v1 frames, or when no mid was found, it is
/// the four-corner fit as before. Mid anchors are ignored for v1 grid sizes (a spurious mid match must never
/// bend a v1 or patch-modem frame). v3 skips the band-edge `refine_anchors` iterations: tag borders are not
/// the concentric-anchor band pattern.
pub fn grid_homography(set: &CornerSet, n: usize, luma: &LumaPlane, version: u8) -> Option<Homography> {
    let centers = anchor_center_points(n);
    let use_mids = version >= 2 && set.mids.iter().any(|m| m.is_some());
    let fit = |corner_pts: &[[f64; 2]; 4]| -> Option<Homography> {
        if !use_mids {
            return homography_from_4(&centers, corner_pts);
        }
        let mut src: Vec<[f64; 2]> = centers.to_vec();
        let mut dst: Vec<[f64; 2]> = corner_pts.to_vec();
        let mids = mid_center_points(n);
        for (i, m) in set.mids.iter().enumerate() {
            if let Some(m) = m {
                src.push(mids[i]);
                dst.push(*m);
            }
        }
        homography_from_points(&src, &dst)
    };
    let mut h = fit(&set.points)?;
    if version == APRILTAG_CODEC_VERSION {
        return Some(h);
    }
    for _ in 0..2 {
        let Some(refined) = refine_anchors(&h, n, luma) else {
            break;
        };
        let Some(h2) = fit(&refined) else {
            break;
        };
        h = h2;
    }
    Some(h)
}

/// RMS reprojection error (px) of the detected anchor centers through a fitted homography: the four corners
/// plus every attached mid-edge anchor on v2 frames (mirrors `grid_homography`'s point set, so a v2 frame's
/// value is the eight-point fit residual). Measured against the *detected* centers, not the sub-cell-refined
/// ones the fit passes through — so it also carries the anchor-refinement displacement, and a v1 frame (exact
/// four-point fit) reads small-but-nonzero rather than zero. `None` when there are no points to check.
/// Mirrors `homographyCornerError` in `packages/core/src/facet/detect.ts`.
pub fn homography_corner_error(set: &CornerSet, n: usize, h: &Homography, version: u8) -> Option<f64> {
    let mut src: Vec<[f64; 2]> = anchor_center_points(n).to_vec();
    let mut dst: Vec<[f64; 2]> = set.points.to_vec();
    if version >= 2 {
        let mids = mid_center_points(n);
        for (i, m) in set.mids.iter().enumerate() {
            if let Some(m) = m {
                src.push(mids[i]);
                dst.push(*m);
            }
        }
    }
    if src.is_empty() {
        return None;
    }
    let mut se = 0.0;
    for (s, d) in src.iter().zip(dst.iter()) {
        let [u, v] = project(h, s[0], s[1]);
        se += (u - d[0]).powi(2) + (v - d[1]).powi(2);
    }
    Some((se / src.len() as f64).sqrt())
}

fn mean_luma(h: &Homography, luma: &LumaPlane, cx: f64, cy: f64, r: f64) -> f64 {
    let mut acc = 0.0;
    let mut cnt = 0u32;
    let step = r / 2.0;
    let mut dy = -r;
    while dy <= r + 1e-9 {
        let mut dx = -r;
        while dx <= r + 1e-9 {
            let [u, v] = project(h, cx + dx, cy + dy);
            let s = sample_luma(luma, u, v);
            if s.is_finite() {
                acc += s;
                cnt += 1;
            }
            dx += step;
        }
        dy += step;
    }
    if cnt > 0 { acc / cnt as f64 } else { f64::NAN }
}

fn refine_anchors(h: &Homography, n: usize, luma: &LumaPlane) -> Option<[[f64; 2]; 4]> {
    let centers = anchor_center_points(n);
    let tl = centers[0];
    let bl = centers[3];
    let white = mean_luma(h, luma, tl[0], tl[1], 0.6);
    let dark = mean_luma(h, luma, bl[0], bl[1], 1.2);
    if !(white > dark + 0.05) {
        return None;
    }
    let min_step = 0.1 * (white - dark);
    let mut out = [[0.0f64; 2]; 4];
    for (o, &[cx, cy]) in out.iter_mut().zip(centers.iter()) {
        let dx = axis_shift(h, luma, cx, cy, 0, min_step).unwrap_or(0.0);
        let dy = axis_shift(h, luma, cx, cy, 1, min_step).unwrap_or(0.0);
        *o = project(h, cx + dx, cy + dy);
    }
    if out.iter().any(|[u, v]| !u.is_finite() || !v.is_finite()) {
        return None;
    }
    Some(out)
}

const PROFILE_STEP: f64 = 0.05;
const PROFILE_FROM: f64 = 2.3;
const PROFILE_SAMPLES: usize = 29; // 2.3 … 3.7 cells

/// Center correction (grid units) along one axis. On every line through an anchor within ±1.5 cells of its
/// center, band 1 (dark) meets band 0 (light) exactly 3 cells from the center on both sides.
fn axis_shift(
    h: &Homography,
    luma: &LumaPlane,
    cx: f64,
    cy: f64,
    axis: u8,
    min_step: f64,
) -> Option<f64> {
    let mut shifts: Vec<f64> = Vec::with_capacity(4);
    for o in [-1.5, -0.5, 0.5, 1.5] {
        let plus = rising_edge(h, luma, cx, cy, axis, o, 1.0, min_step);
        let minus = rising_edge(h, luma, cx, cy, axis, o, -1.0, min_step);
        if let (Some(p), Some(m)) = (plus, minus) {
            shifts.push((p - m) / 2.0);
        }
    }
    if shifts.is_empty() {
        return None;
    }
    shifts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = shifts.len() >> 1;
    let med = if shifts.len() % 2 == 1 {
        shifts[mid]
    } else {
        (shifts[mid - 1] + shifts[mid]) / 2.0
    };
    if med.abs() <= 0.6 { Some(med) } else { None }
}

/// Distance from the center (cells) of the steepest outward rising edge in 2.3…3.7 cells; sub-sample accurate.
fn rising_edge(
    h: &Homography,
    luma: &LumaPlane,
    cx: f64,
    cy: f64,
    axis: u8,
    o: f64,
    dir: f64,
    min_step: f64,
) -> Option<f64> {
    let mut prof = [0.0f64; PROFILE_SAMPLES];
    for (i, p) in prof.iter_mut().enumerate() {
        let t = PROFILE_FROM + i as f64 * PROFILE_STEP;
        let x = if axis == 0 { cx + dir * t } else { cx + o };
        let y = if axis == 0 { cy + o } else { cy + dir * t };
        let [u, v] = project(h, x, y);
        let s = sample_luma(luma, u, v);
        if !s.is_finite() {
            return None;
        }
        *p = s;
    }
    let mut best: usize = 0;
    let mut found = false;
    let mut best_g = f64::NEG_INFINITY;
    for i in 1..PROFILE_SAMPLES - 1 {
        let g = prof[i + 1] - prof[i - 1];
        if g > best_g {
            best_g = g;
            best = i;
            found = true;
        }
    }
    if !found || !(2..=PROFILE_SAMPLES - 3).contains(&best) || best_g < min_step {
        return None;
    }
    let gm = prof[best] - prof[best - 2];
    let gp = prof[best + 2] - prof[best];
    let den = gm - 2.0 * best_g + gp;
    let frac = if den < 0.0 {
        ((0.5 * (gm - gp)) / den).clamp(-0.5, 0.5)
    } else {
        0.0
    };
    Some(PROFILE_FROM + (best as f64 + frac) * PROFILE_STEP)
}

/// Mean anchor-to-anchor distance divided by its length in cells: sensor pixels per grid cell.
pub fn pixels_per_cell(h: &Homography, n: usize) -> f64 {
    let c: [[f64; 2]; 4] = anchor_center_points(n).map(|[x, y]| project(h, x, y));
    let mut sum = 0.0;
    for i in 0..4 {
        let a = c[i];
        let b = c[(i + 1) % 4];
        sum += js_hypot(b[0] - a[0], b[1] - a[1]);
    }
    sum / 4.0 / (n as f64 - ANCHOR_CELLS as f64)
}
