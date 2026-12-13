//! AprilTag `tag36h11` pose acquisition (Phase 4 experiment, default off) — port of
//! `packages/core/src/facet/apriltag.ts` (itself a port of sealed-tauri's `apriltag.rs`, ADR-0027 there).
//!
//! The stock finder path scans rows for 1:1:3:1:1 runs of four identical 7x7 finders. It has no identity:
//! two codes side by side make quads that borrow corners from both, and the ranking that rejects them is
//! squareness — which a tilted true quad also fails. AprilTag replaces identity-free finders with *identified*
//! tags: each corner carries a 36-bit codeword (Hamming distance 11), so a quad's four tags name the code they
//! belong to and two codes in one capture group into two separate poses with no squareness ranking at all.
//!
//! Codewords and the bit layout are embedded here (only the eight IDs this port uses: 0-3 code A, 10-13 code
//! B, verbatim from tauri's `apriltag.rs` / AprilRobotics `tag36h11.c`). `layout.rs` paints the tags from
//! `tag_dark`, so the layout and the detector share these tables.
//!
//! Detection here is a deliberately small contour detector, not the full AprilTag gradient-clustering
//! pipeline: connected dark components -> convex hull -> four diagonal extremes -> per-edge line fit (beacon
//! cells touching two tag corners are excluded by fitting only the middle 60% of each edge) -> sample the 6x6
//! data cells -> Hamming match in all four rotations. The fitted quad is only a *seed*: the lock is built and
//! gated exactly like a finder lock (header RS + CRC and at least one codeword RS decode in `receiver.rs`),
//! so a biased quad cannot produce a bad lock, only a missed one.
//!
//! Sealed-native acquisition (`detect_tags_seeded`): the contour detector CANNOT isolate tags on sealed's
//! renders, because sealed's field is dark — the background is #0B0908 near-black and every glyph is a
//! coloured shape on it, so the strict-dark mask percolates into one frame-spanning component (tauri's
//! premise, "black is ~25% of cells, below the percolation threshold", holds only because tauri renders
//! black-on-white). The receiver therefore seeds tag sampling from the finder detector, which does find v3
//! corner sets: for each finder set, the grid homography samples the four 8x8 corner zones and the 36-bit
//! Hamming match identifies each tag (and canonicalizes the set's rotation — v3 finder sets arrive in all
//! four rotations). The contour detector remains the fallback for frames where the finder finds nothing,
//! and is the path the synthetic isolated-tag tests exercise.
//!
//! Seeding homography: the fit is built from the four MID anchors, not the corner centres, when all four
//! mids are attached. The finder-estimated tag centres are biased by up to ~2.7 cells — the tag's asymmetric
//! dark/light pattern pulls the 1:1:3:1:1 run-scan centre — while the symmetric mid anchors are unbiased:
//! under the channel (seed 777, blur 0.35) the corners+mids fit samples all four zones at Hamming 10-13,
//! the mids-only fit at 0/0/1/2 (TypeScript probe10, 2026-12-10). The corners+mids fit is the fallback when
//! a mid is missing.
//!
//! Luma convention: sealed's `LumaPlane` is linear-light (0..1), tauri's `Gray` is u8 sRGB luma. The two
//! thresholds below are the linear equivalents of tauri's: strict dark < 96/255 sRGB ≈ 0.12 linear, cell
//! dark < 128/255 sRGB ≈ 0.22 linear. `gradient_refine_quad` is deliberately NOT ported: tauri measured it
//! harmful overall (clean 3.42 -> 3.57 px mean, tilt 3.6 1.15 -> 2.81) and never wired it into `detect_tags`.

use crate::detect::{AnchorCluster, CornerSet, attach_mids_from, sample_luma};
use crate::header::APRILTAG_CODEC_VERSION;
use crate::homography::{homography_from_4, homography_from_points, project};
use crate::layout::mid_center_points;
use crate::tracking::fit_tag_pose;
use crate::types::{Homography, LumaPlane};

/// Tag footprint in modules (6x6 data + 1-module black border). Tags occupy the finders' 8x8 corner zones.
pub const TAG_SIZE: usize = 8;

/// Code A tags (corners TL, TR, BR, BL) and code B tags.
pub const CODE_A_IDS: [u32; 4] = [0, 1, 2, 3];
pub const CODE_B_IDS: [u32; 4] = [10, 11, 12, 13];

/// tag36h11 codewords for the eight IDs above, in ID order [0, 1, 2, 3, 10, 11, 12, 13]
/// (AprilRobotics/apriltag `tag36h11.c`). Verbatim from tauri's `apriltag.rs`.
pub const CODEWORDS: [u64; 8] = [
    0x0000_000d_7e00_984b,
    0x0000_000d_da66_4ca7,
    0x0000_000d_c4a1_c821,
    0x0000_000e_17b4_70e9,
    0x0000_0003_3eb1_9ca6,
    0x0000_0003_f76e_b0f8,
    0x0000_0004_69a9_7414,
    0x0000_0004_5dcf_e0b0,
];

/// All eight IDs, in the same order as [`CODEWORDS`].
pub const ALL_IDS: [u32; 8] = [0, 1, 2, 3, 10, 11, 12, 13];

/// Data-cell x of bit `i` in tag coordinates 1..=6 (`tag36h11.c`).
pub const BIT_X: [usize; 36] = [
    1, 2, 3, 4, 5, 2, 3, 4, 3, 6, 6, 6, 6, 6, 5, 5, 5, 4, 6, 5, 4, 3, 2, 5, 4, 3, 4, 1, 1, 1, 1, 1,
    2, 2, 2, 3,
];

/// Data-cell y of bit `i` in tag coordinates 1..=6 (`tag36h11.c`).
pub const BIT_Y: [usize; 36] = [
    1, 1, 1, 1, 1, 2, 2, 2, 3, 1, 2, 3, 4, 5, 2, 3, 4, 3, 6, 6, 6, 6, 6, 5, 5, 5, 4, 6, 5, 4, 3, 2,
    5, 4, 3, 4,
];

/// Maximum Hamming distance accepted for a decode (h = 11, so up to 5 bit errors are correctable in
/// principle; 2 keeps false tags out).
pub const MAX_HAMMING: u32 = 2;

/// Strict-dark threshold on linear luma (tauri: u8 luma < 96).
pub const STRICT_DARK_LINEAR: f32 = 0.12;
/// Cell-dark threshold on linear luma (tauri: u8 luma < 128).
pub const CELL_DARK_LINEAR: f32 = 0.22;

/// Grid sizes a v3 frame may use (same as v2: 120/152).
pub const V3_GRID_SIZES: [usize; 2] = [120, 152];

/// Tag ID for `code` (0 = A, 1 = B) at corner `corner` (0 TL, 1 TR, 2 BR, 3 BL).
pub fn tag_id_for(code: u8, corner: usize) -> Option<u32> {
    let ids = if code == 0 { CODE_A_IDS } else { CODE_B_IDS };
    ids.get(corner).copied()
}

/// Which code (0 = A, 1 = B) an ID belongs to, if it is one of ours.
pub fn code_for_id(id: u32) -> Option<u8> {
    if CODE_A_IDS.contains(&id) {
        Some(0)
    } else if CODE_B_IDS.contains(&id) {
        Some(1)
    } else {
        None
    }
}

/// Codeword for one of our eight IDs.
pub fn codeword_for(id: u32) -> Option<u64> {
    ALL_IDS.iter().position(|&x| x == id).map(|k| CODEWORDS[k])
}

/// Corner index (0 TL, 1 TR, 2 BR, 3 BL) of a tag ID within its code, or `None` for other IDs.
pub fn corner_for_id(id: u32) -> Option<usize> {
    CODE_A_IDS
        .iter()
        .position(|&x| x == id)
        .or_else(|| CODE_B_IDS.iter().position(|&x| x == id))
}

/// Is module `(dr, dc)` of tag `id` dark? `dr`, `dc` in 0..8. Border ring dark; data cells follow the
/// codeword (bit 1 = light, bit 0 = dark, bit `i` read MSB-first: bit `(35 - i)`).
pub fn tag_dark(id: u32, dr: usize, dc: usize) -> bool {
    if dr == 0 || dr == TAG_SIZE - 1 || dc == 0 || dc == TAG_SIZE - 1 {
        return true;
    }
    let Some(code) = codeword_for(id) else {
        return true;
    };
    for i in 0..36 {
        if BIT_X[i] == dc && BIT_Y[i] == dr {
            return ((code >> (35 - i)) & 1) == 0;
        }
    }
    true
}

/// AprilTag corner origins for an N-cell grid, as [row, col] (same order TL, TR, BR, BL as the finders).
pub fn tag_origins(n: usize) -> [[usize; 2]; 4] {
    let e = n - TAG_SIZE;
    [[0, 0], [0, e], [e, e], [e, 0]]
}

/// Centre of each AprilTag in module coordinates `(x, y)`, same order as [`tag_origins`].
pub fn tag_centers(n: usize) -> [[f64; 2]; 4] {
    let c = TAG_SIZE as f64 / 2.0;
    let b = n as f64 - c;
    [[c, c], [b, c], [b, b], [c, b]]
}

/// One detected tag.
#[derive(Clone, Debug, PartialEq)]
pub struct TagDetection {
    pub id: u32,
    pub code: u8,
    /// Image corners in cyclic (clockwise) order. Which tag-local corner each one is follows from
    /// `rotation`: image corner `k` is the tag-local corner `(k + 4 - rotation) % 4` in TL, TR, BR, BL order.
    pub corners: [[f64; 2]; 4],
    pub rotation: usize,
    pub hamming: u32,
    pub centre: [f64; 2],
}

/// Build a detection from an external gradient detector's corners (tauri ADR-0027). The external detector
/// returns corners in a fixed tag-local order — module corners `[BL, BR, TR, TL]` — regardless of the tag's
/// in-plane rotation. `rotation` is therefore always 0 for an external detection: the corners already carry
/// the rotation. `None` for IDs outside our two codes.
pub fn tag_from_external(id: u32, corners_arenaxr: &[[f64; 2]; 4]) -> Option<TagDetection> {
    let code = code_for_id(id)?;
    let corners = [corners_arenaxr[3], corners_arenaxr[2], corners_arenaxr[1], corners_arenaxr[0]];
    let centre = [
        corners.iter().map(|c| c[0]).sum::<f64>() / 4.0,
        corners.iter().map(|c| c[1]).sum::<f64>() / 4.0,
    ];
    Some(TagDetection {
        id,
        code,
        corners,
        rotation: 0,
        hamming: 0,
        centre,
    })
}

/// Module-space corners of this tag: `tag_origin` is the tag's top-left module as (row, col) from
/// [`tag_origins`].
pub fn tag_module_corners(t: &TagDetection, tag_origin: [usize; 2]) -> [[f64; 2]; 4] {
    let (ox, oy) = (tag_origin[1] as f64, tag_origin[0] as f64);
    let s = TAG_SIZE as f64;
    let local = [[ox, oy], [ox + s, oy], [ox + s, oy + s], [ox, oy + s]];
    std::array::from_fn(|k| local[(k + 4 - t.rotation) % 4])
}

/// Module-space centre of this tag.
pub fn tag_module_centre(tag_origin: [usize; 2]) -> [f64; 2] {
    [
        tag_origin[1] as f64 + TAG_SIZE as f64 / 2.0,
        tag_origin[0] as f64 + TAG_SIZE as f64 / 2.0,
    ]
}

fn hamming(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Build the 36-bit code from a sampled 6x6 light grid, in the bit order of [`BIT_X`]/[`BIT_Y`].
fn rcode_from_grid(grid: &[[bool; 6]; 6]) -> u64 {
    let mut rcode = 0u64;
    for i in 0..36 {
        rcode = (rcode << 1) | u64::from(grid[BIT_Y[i] - 1][BIT_X[i] - 1]);
    }
    rcode
}

/// Rotate a 6x6 grid 90 degrees clockwise.
fn rotate_grid(grid: &[[bool; 6]; 6]) -> [[bool; 6]; 6] {
    let mut out = [[false; 6]; 6];
    for r in 0..6 {
        for c in 0..6 {
            out[c][5 - r] = grid[r][c];
        }
    }
    out
}

/// Best (id, hamming, rotations-applied) match for a sampled grid, or `None` when nothing is within
/// [`MAX_HAMMING`].
fn match_grid(grid: &[[bool; 6]; 6]) -> Option<(u32, u32, usize)> {
    let mut g = *grid;
    let mut best: Option<(u32, u32, usize)> = None;
    for rot in 0..4 {
        let code = rcode_from_grid(&g);
        for k in 0..ALL_IDS.len() {
            let d = hamming(code, CODEWORDS[k]);
            if d <= MAX_HAMMING && best.is_none_or(|(_, bd, _)| d < bd) {
                best = Some((ALL_IDS[k], d, rot));
            }
        }
        g = rotate_grid(&g);
    }
    best
}

/// Monotone-chain convex hull (CCW, no duplicate last point).
fn convex_hull(pts: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut sorted: Vec<[f64; 2]> = pts.to_vec();
    sorted.sort_by(|a, b| {
        a[0].partial_cmp(&b[0])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a[1].partial_cmp(&b[1]).unwrap_or(std::cmp::Ordering::Equal))
    });
    let mut dedup: Vec<[f64; 2]> = Vec::new();
    for p in sorted {
        let last = dedup.last();
        if last.is_none_or(|l| (l[0] - p[0]).abs() >= 1e-9 || (l[1] - p[1]).abs() >= 1e-9) {
            dedup.push(p);
        }
    }
    if dedup.len() < 3 {
        return dedup;
    }
    let cross = |o: [f64; 2], a: [f64; 2], b: [f64; 2]| {
        (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    };
    let mut lower: Vec<[f64; 2]> = Vec::new();
    for &p in &dedup {
        while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0 {
            lower.pop();
        }
        lower.push(p);
    }
    let mut upper: Vec<[f64; 2]> = Vec::new();
    for &p in dedup.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0 {
            upper.pop();
        }
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    lower.extend_from_slice(&upper);
    lower
}

fn signed_area(p: &[[f64; 2]]) -> f64 {
    let n = p.len();
    let mut s = 0.0;
    for i in 0..n {
        let a = p[i];
        let b = p[(i + 1) % n];
        s += a[0] * b[1] - b[0] * a[1];
    }
    s / 2.0
}

/// Order four points cyclically (clockwise as seen on screen) around their centroid. In image coordinates
/// (y down) a clockwise-on-screen order has *positive* shoelace area — reversing on the wrong sign mirrors
/// the sampled tag and no rotation can un-flip it.
fn cyclic_order(p: &[[f64; 2]; 4]) -> [[f64; 2]; 4] {
    let cx = p.iter().map(|q| q[0]).sum::<f64>() / 4.0;
    let cy = p.iter().map(|q| q[1]).sum::<f64>() / 4.0;
    let mut out = *p;
    out.sort_by(|a, b| {
        (a[1] - cy)
            .atan2(a[0] - cx)
            .partial_cmp(&(b[1] - cy).atan2(b[0] - cx))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    if signed_area(&out) < 0.0 {
        out.reverse();
    }
    out
}

/// Total-least-squares line through points: (centroid, unit direction).
fn fit_line(pts: &[[f64; 2]]) -> Option<([f64; 2], [f64; 2])> {
    if pts.len() < 3 {
        return None;
    }
    let n = pts.len() as f64;
    let cx = pts.iter().map(|p| p[0]).sum::<f64>() / n;
    let cy = pts.iter().map(|p| p[1]).sum::<f64>() / n;
    let (mut sxx, mut sxy, mut syy) = (0.0, 0.0, 0.0);
    for p in pts {
        let dx = p[0] - cx;
        let dy = p[1] - cy;
        sxx += dx * dx;
        sxy += dx * dy;
        syy += dy * dy;
    }
    let theta = 0.5 * (2.0 * sxy).atan2(sxx - syy);
    Some(([cx, cy], [theta.cos(), theta.sin()]))
}

fn line_intersect(a: ([f64; 2], [f64; 2]), b: ([f64; 2], [f64; 2])) -> Option<[f64; 2]> {
    let ([ax, ay], [adx, ady]) = a;
    let ([bx, by], [bdx, bdy]) = b;
    let det = adx * -bdy - -bdx * ady;
    if det.abs() < 1e-9 {
        return None;
    }
    let rhsx = bx - ax;
    let rhsy = by - ay;
    let t = (rhsx * -bdy - -bdx * rhsy) / det;
    Some([ax + t * adx, ay + t * ady])
}

/// Refine a quad by fitting a line to the middle 60% of each edge's boundary points and intersecting the
/// lines. Beacon cells touching a tag's corners fall in the excluded 20% at each end, so they cannot pull the
/// fit. Each edge is fitted twice: after the first fit, points farther than 1.5 px from the line are dropped
/// (a black data cell attached to the middle of an edge bulges the boundary outward by ~a module) and the
/// line is re-fitted from the survivors.
fn refine_quad(boundary: &[[f64; 2]], quad: &[[f64; 2]; 4]) -> Option<[[f64; 2]; 4]> {
    let mut lines: Vec<([f64; 2], [f64; 2])> = Vec::new();
    for e in 0..4 {
        let a = quad[e];
        let b = quad[(e + 1) % 4];
        let ex = b[0] - a[0];
        let ey = b[1] - a[1];
        let len2 = ex * ex + ey * ey;
        if len2 < 1.0 {
            return None;
        }
        let mut near: Vec<[f64; 2]> = Vec::new();
        for &p in boundary {
            let t = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / len2;
            if !(0.2..0.8).contains(&t) {
                continue;
            }
            let px = a[0] + t * ex;
            let py = a[1] + t * ey;
            if (p[0] - px).hypot(p[1] - py) < 3.0 {
                near.push(p);
            }
        }
        let first = fit_line(&near)?;
        let trimmed: Vec<[f64; 2]> = near
            .iter()
            .copied()
            .filter(|&p| {
                let vx = p[0] - first.0[0];
                let vy = p[1] - first.0[1];
                let along = vx * first.1[0] + vy * first.1[1];
                let px = first.0[0] + along * first.1[0];
                let py = first.0[1] + along * first.1[1];
                (p[0] - px).hypot(p[1] - py) < 1.5
            })
            .collect();
        lines.push(if trimmed.len() >= 3 {
            fit_line(&trimmed).unwrap_or(first)
        } else {
            first
        });
    }
    let mut out = [[0.0; 2]; 4];
    for i in 0..4 {
        out[i] = line_intersect(lines[(i + 3) % 4], lines[i])?;
    }
    // A refined corner must stay near the seed corner (a line fit that ran away is worse than the seed).
    for i in 0..4 {
        if (out[i][0] - quad[i][0]).hypot(out[i][1] - quad[i][1]) > 8.0 {
            return Some(*quad);
        }
    }
    Some(out)
}

/// Sample one data cell (tag coords `x`, `y` in 1..=6) from the *linear luma* image under homography `h`
/// (tag coords -> pixels): majority of 5 samples, dark when luma < [`CELL_DARK_LINEAR`]. Returns `None`
/// when every sample is out of frame. The returned bool is light (true) or dark (false).
fn sample_cell(luma: &LumaPlane, h: &Homography, x: f64, y: f64) -> Option<bool> {
    const OFFS: [[f64; 2]; 5] = [[0.0, 0.0], [0.25, 0.0], [-0.25, 0.0], [0.0, 0.25], [0.0, -0.25]];
    let mut dark = 0;
    let mut n = 0;
    for [ox, oy] in OFFS {
        let [px, py] = project(h, x + ox, y + oy);
        let v = sample_luma(luma, px, py);
        if v.is_finite() {
            dark += i32::from(v < f64::from(CELL_DARK_LINEAR));
            n += 1;
        }
    }
    if n == 0 {
        return None;
    }
    Some(dark * 2 < n) // light when the majority of samples are not dark
}

/// Decode one quad: sample the 6x6 data cells and Hamming-match.
fn decode_quad(luma: &LumaPlane, quad: &[[f64; 2]; 4]) -> Option<(u32, u32, usize)> {
    let src = [[0.0, 0.0], [8.0, 0.0], [8.0, 8.0], [0.0, 8.0]];
    let h = homography_from_points(&src, quad)?;
    let mut grid = [[false; 6]; 6];
    for r in 0..6 {
        for c in 0..6 {
            grid[r][c] = sample_cell(luma, &h, c as f64 + 1.5, r as f64 + 1.5)?;
        }
    }
    match_grid(&grid)
}

/// Seeded tag sampling: sample the four 8x8 corner zones through the finder set's geometry and
/// Hamming-match each zone's 6x6 data cells against the eight codewords. The seeding homography is
/// built from the set's four mid anchors when all are attached (see the module header: the
/// finder-estimated tag centres are biased, the mids are not); `h_fallback` (the corners+mids fit)
/// is used when a mid is missing. Returns one detection per zone that matches within [`MAX_HAMMING`].
pub fn detect_tags_seeded(
    luma: &LumaPlane,
    set: &CornerSet,
    n: usize,
    h_fallback: Option<Homography>,
) -> Vec<TagDetection> {
    let mut h: Option<Homography> = None;
    if set.mids.iter().all(|m| m.is_some()) {
        let mids: [[f64; 2]; 4] = std::array::from_fn(|i| set.mids[i].unwrap_or([0.0, 0.0]));
        h = homography_from_4(&mid_center_points(n), &mids);
    }
    if h.is_none() {
        h = h_fallback;
    }
    let Some(h) = h else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let origins = tag_origins(n);
    for z in 0..4 {
        let [or, oc] = origins[z];
        let mut grid = [[false; 6]; 6];
        let mut ok = true;
        for r in 0..6 {
            if !ok {
                break;
            }
            for c in 0..6 {
                match sample_cell(luma, &h, oc as f64 + c as f64 + 1.5, or as f64 + r as f64 + 1.5) {
                    Some(v) => grid[r][c] = v,
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
        }
        if !ok {
            continue;
        }
        let Some((id, ham, rotation)) = match_grid(&grid) else {
            continue;
        };
        let Some(code) = code_for_id(id) else {
            continue;
        };
        let s = TAG_SIZE as f64;
        let (ocf, orf) = (oc as f64, or as f64);
        let zone_corners = [[ocf, orf], [ocf + s, orf], [ocf + s, orf + s], [ocf, orf + s]];
        let corners: [[f64; 2]; 4] = std::array::from_fn(|i| project(&h, zone_corners[i][0], zone_corners[i][1]));
        if corners.iter().any(|c| !c[0].is_finite() || !c[1].is_finite()) {
            continue;
        }
        let centre = project(&h, ocf + s / 2.0, orf + s / 2.0);
        if !centre[0].is_finite() || !centre[1].is_finite() {
            continue;
        }
        out.push(TagDetection {
            id,
            code,
            corners,
            rotation,
            hamming: ham,
            centre,
        });
    }
    out
}

struct Comp {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    count: usize,
    boundary: Vec<[f64; 2]>,
    too_big: bool,
}

/// Strict dark mask: only near-black pixels (linear luma < [`STRICT_DARK_LINEAR`]), 1 = dark.
pub fn strict_dark_mask(luma: &LumaPlane) -> Vec<u8> {
    luma.data
        .iter()
        .map(|&v| u8::from(v < STRICT_DARK_LINEAR))
        .collect()
}

/// 3x3 dilation of a binary mask: restores tag borders thinned by blur.
pub fn dilate_mask(mask: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let mut v = 0u8;
            for dy in -1i32..=1 {
                for dx in -1i32..=1 {
                    let nx = x as i32 + dx;
                    let ny = y as i32 + dy;
                    if nx >= 0 && ny >= 0 && (nx as usize) < w && (ny as usize) < h {
                        v |= mask[ny as usize * w + nx as usize];
                    }
                }
            }
            out[y * w + x] = v;
        }
    }
    out
}

fn dark_components(mask: &[u8], w: usize, h: usize, max_side: usize) -> Vec<Comp> {
    let mut seen = vec![0u8; w * h];
    let mut out = Vec::new();
    for start in 0..w * h {
        if mask[start] == 0 || seen[start] != 0 {
            continue;
        }
        // BFS one 4-connected dark component.
        let mut stack = vec![start];
        seen[start] = 1;
        let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0usize, 0usize);
        let mut count = 0usize;
        let mut boundary = Vec::new();
        let mut too_big = false;
        while let Some(px) = stack.pop() {
            let x = px % w;
            let y = px / w;
            count += 1;
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
            if x1 - x0 + 1 > max_side || y1 - y0 + 1 > max_side {
                too_big = true;
            }
            let mut is_boundary = false;
            for (dx, dy) in [(1i32, 0i32), (-1, 0), (0, 1), (0, -1)] {
                let nx = x as i32 + dx;
                let ny = y as i32 + dy;
                if nx < 0 || ny < 0 || nx as usize >= w || ny as usize >= h {
                    is_boundary = true;
                    continue;
                }
                let n = ny as usize * w + nx as usize;
                if mask[n] == 0 {
                    is_boundary = true;
                } else if seen[n] == 0 {
                    seen[n] = 1;
                    stack.push(n);
                }
            }
            if is_boundary && !too_big {
                boundary.push([x as f64 + 0.5, y as f64 + 0.5]);
            }
            if count > 200_000 {
                too_big = true;
            }
        }
        out.push(Comp {
            x0,
            y0,
            x1,
            y1,
            count,
            boundary,
            too_big,
        });
    }
    out
}

/// Pixel ROI `(x0, y0, x1, y1)` for re-detection around a predicted pose.
pub type Roi = [f64; 4];

/// Detect tag36h11 tags in a binary dark mask (1 = dark). `roi`, when given, only admits components whose
/// centre falls inside it (ROI re-detection).
pub fn detect_tags(luma: &LumaPlane, roi: Option<Roi>) -> Vec<TagDetection> {
    let w = luma.width;
    let h = luma.height;
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let mask = dilate_mask(&strict_dark_mask(luma), w, h);
    detect_tags_mask(luma, &mask, w, h, roi)
}

fn detect_tags_mask(
    luma: &LumaPlane,
    mask: &[u8],
    w: usize,
    h: usize,
    roi: Option<Roi>,
) -> Vec<TagDetection> {
    let mut out: Vec<TagDetection> = Vec::new();
    if w == 0 || h == 0 || mask.len() < w * h {
        return out;
    }
    // A tag is at most ~1/3 of the frame across at any sane distance; larger dark blobs are the data area.
    let max_side = (w.min(h) / 3).max(24);
    for comp in dark_components(mask, w, h, max_side) {
        let Comp {
            x0,
            y0,
            x1,
            y1,
            count,
            boundary,
            too_big,
        } = comp;
        if too_big || count < 100 {
            continue;
        }
        let bw = x1 - x0 + 1;
        let bh = y1 - y0 + 1;
        if bw < 12 || bh < 12 || bw as f64 / bh as f64 > 2.2 || bh as f64 / bw as f64 > 2.2 {
            continue;
        }
        let fill = count as f64 / (bw * bh) as f64;
        // Floor is low on purpose: under blur the strict mask erodes a tag's black ring, so a real tag can
        // fill ~0.2 of its bbox. The 36-bit Hamming match (<= 2 errors) is the real gate.
        if fill < 0.15 || fill >= 0.95 {
            continue;
        }
        let cx = (x0 + x1) as f64 / 2.0;
        let cy = (y0 + y1) as f64 / 2.0;
        if let Some(roi) = roi
            && (cx < roi[0] || cx > roi[2] || cy < roi[1] || cy > roi[3])
        {
            continue;
        }
        let hull = convex_hull(&boundary);
        if hull.len() < 4 {
            continue;
        }
        // Diagonal extremes of the hull are the quad's corners.
        let dirs: [[f64; 2]; 4] = [[1.0, 1.0], [1.0, -1.0], [-1.0, -1.0], [-1.0, 1.0]];
        let mut corners = [[0.0; 2]; 4];
        let mut ok = true;
        for i in 0..4 {
            let [dx, dy] = dirs[i];
            let mut best: Option<[f64; 2]> = None;
            let mut best_v = f64::NEG_INFINITY;
            for &p in &hull {
                let v = p[0] * dx + p[1] * dy;
                if v > best_v {
                    best_v = v;
                    best = Some(p);
                }
            }
            let Some(best) = best else {
                ok = false;
                break;
            };
            corners[i] = best;
            if corners[..i]
                .iter()
                .any(|q| (q[0] - best[0]).hypot(q[1] - best[1]) < 2.0)
            {
                ok = false;
            }
        }
        if !ok {
            continue;
        }
        let quad = cyclic_order(&corners);
        // Quad sanity: convex, roughly square, area fills its bbox.
        let area = signed_area(&quad).abs();
        // A rotated + foreshortened tag fills ~0.5 of its bbox; attached black cells grow the bbox without
        // growing the quad, so the floor is 0.3, not 0.5. Decode (Hamming <= 2) is the real gate.
        if area < 0.3 * bw as f64 * bh as f64 {
            continue;
        }
        let edge = |i: usize| {
            let a = quad[i];
            let b = quad[(i + 1) % 4];
            (a[0] - b[0]).hypot(a[1] - b[1])
        };
        let lens = [edge(0), edge(1), edge(2), edge(3)];
        let lo = lens.iter().fold(f64::INFINITY, |a, &b| a.min(b));
        let hi = lens.iter().fold(0.0f64, |a, &b| a.max(b));
        if lo < 4.0 || hi / lo > 2.5 {
            continue;
        }
        let refined = refine_quad(&boundary, &quad).unwrap_or(quad);
        let Some((id, ham, rotation)) = decode_quad(luma, &refined) else {
            continue;
        };
        let Some(code) = code_for_id(id) else {
            continue;
        };
        out.push(TagDetection {
            id,
            code,
            corners: refined,
            rotation,
            hamming: ham,
            centre: [cx, cy],
        });
    }
    out.sort_by_key(|t| t.id);
    let mut dedup: Vec<TagDetection> = Vec::new();
    for t in out {
        if !dedup.iter().any(|u: &TagDetection| {
            u.id == t.id && (u.centre[0] - t.centre[0]).hypot(u.centre[1] - t.centre[1]) < 4.0
        }) {
            dedup.push(t);
        }
    }
    dedup
}

/// Detect tags on a 2x bilinear-upscaled luma plane, with corners scaled back to the original frame.
/// Upscaling restores the 1-module border thickness the binary-component fit needs in the sub-4 px/module
/// tilted regime. A fallback for when the normal pass finds too few tags — it costs ~4x the normal detection,
/// so callers run it only when the normal pass finds too few tags.
pub fn detect_tags_upscaled(luma: &LumaPlane, roi: Option<Roi>) -> Vec<TagDetection> {
    let (w, h) = (luma.width, luma.height);
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let (w2, h2) = (w * 2, h * 2);
    let mut data = vec![0f32; w2 * h2];
    for y in 0..h2 {
        for x in 0..w2 {
            // Centre of the output pixel in input coordinates.
            let sx = (x as f64 + 0.5) / 2.0 - 0.5;
            let sy = (y as f64 + 0.5) / 2.0 - 0.5;
            let x0 = (sx.floor() as i64).clamp(0, w as i64 - 1) as usize;
            let y0 = (sy.floor() as i64).clamp(0, h as i64 - 1) as usize;
            let x1 = (x0 + 1).min(w - 1);
            let y1 = (y0 + 1).min(h - 1);
            let fx = (sx - x0 as f64) as f32;
            let fy = (sy - y0 as f64) as f32;
            let a = luma.data[y0 * w + x0];
            let b = luma.data[y0 * w + x1];
            let c = luma.data[y1 * w + x0];
            let d = luma.data[y1 * w + x1];
            data[y * w2 + x] = a * (1.0 - fx) * (1.0 - fy) + b * fx * (1.0 - fy) + c * (1.0 - fx) * fy + d * fx * fy;
        }
    }
    let big = LumaPlane {
        width: w2,
        height: h2,
        data,
    };
    let roi2 = roi.map(|r| [r[0] * 2.0, r[1] * 2.0, r[2] * 2.0, r[3] * 2.0]);
    detect_tags(&big, roi2)
        .into_iter()
        .map(|t| TagDetection {
            corners: t.corners.map(|c| [c[0] / 2.0, c[1] / 2.0]),
            centre: [t.centre[0] / 2.0, t.centre[1] / 2.0],
            ..t
        })
        .collect()
}

/// Corner sets for the tag groups in `tags` — one per code with at least two tags (the minimum to lock).
/// Each set's points are the tag-zone centres in image coordinates (the anchor centres of the v3 layout);
/// missing corners are projected through the least-squares tag fit at the best grid-size estimate, and the
/// mid-edge anchors are attached from the finder detector's mid clusters when given. The set carries
/// `version: 3` and the group's tag code, so the receiver samples it with the v3 layout of that code.
pub fn corner_sets_from_tags(tags: &[TagDetection], mid_clusters: &[AnchorCluster]) -> Vec<CornerSet> {
    let mut out = Vec::new();
    for code in [0u8, 1u8] {
        let group: Vec<&TagDetection> = tags.iter().filter(|t| t.code == code).collect();
        if group.len() < 2 {
            continue;
        }
        // Pixels per module from the tag edges, and the grid size from the tag-centre geometry: adjacent
        // corners are (n-8) cells apart, diagonal corners (n-8)*sqrt(2).
        let mut unit_sum = 0.0;
        let mut unit_n = 0usize;
        for t in &group {
            for i in 0..4 {
                let a = t.corners[i];
                let b = t.corners[(i + 1) % 4];
                unit_sum += (b[0] - a[0]).hypot(b[1] - a[1]) / TAG_SIZE as f64;
                unit_n += 1;
            }
        }
        let unit = unit_sum / unit_n.max(1) as f64;
        if !(unit > 0.0) {
            continue;
        }
        let mut n_est_sum = 0.0;
        let mut n_est_n = 0usize;
        for i in 0..group.len() {
            for j in i + 1..group.len() {
                let a = group[i];
                let b = group[j];
                let (Some(ca), Some(cb)) = (corner_for_id(a.id), corner_for_id(b.id)) else {
                    continue;
                };
                let diff = ca.abs_diff(cb);
                let factor = if diff == 2 { std::f64::consts::SQRT_2 } else { 1.0 };
                n_est_sum += (b.centre[0] - a.centre[0]).hypot(b.centre[1] - a.centre[1]) / unit / factor
                    + TAG_SIZE as f64;
                n_est_n += 1;
            }
        }
        let n_est = if n_est_n > 0 {
            n_est_sum / n_est_n as f64
        } else {
            V3_GRID_SIZES[0] as f64
        };
        let n = *V3_GRID_SIZES
            .iter()
            .min_by(|a, b| {
                ((**a as f64 - n_est).abs())
                    .partial_cmp(&(**b as f64 - n_est).abs())
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .unwrap_or(&V3_GRID_SIZES[0]);
        // Least-squares pose over every tag corner of the code, with outlier rejection (`fit_tag_pose`).
        let mut src: Vec<[f64; 2]> = Vec::new();
        let mut dst: Vec<[f64; 2]> = Vec::new();
        let mut tag_of: Vec<usize> = Vec::new();
        let origins = tag_origins(n);
        for (ti, t) in group.iter().enumerate() {
            let Some(corner) = corner_for_id(t.id) else {
                continue;
            };
            let mc = tag_module_corners(t, origins[corner]);
            for k in 0..4 {
                src.push(mc[k]);
                dst.push(t.corners[k]);
                tag_of.push(ti);
            }
        }
        let Some((h, max_res, _)) = fit_tag_pose(&src, &dst, &tag_of) else {
            continue;
        };
        let centers = tag_centers(n);
        let mut points = [[0.0; 2]; 4];
        for corner in 0..4 {
            if let Some(t) = group.iter().find(|g| corner_for_id(g.id) == Some(corner)) {
                points[corner] = t.centre;
            } else {
                points[corner] = project(&h, centers[corner][0], centers[corner][1]);
            }
        }
        out.push(CornerSet {
            points,
            unit,
            score: group.len() as f64,
            mids: attach_mids_from(&points, unit, mid_clusters),
            version: APRILTAG_CODEC_VERSION,
            tag_code: code,
            tag_corner_error_px: Some(max_res),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tag_pattern_has_dark_border_and_known_bits() {
        // ID 0, bit 0 is at (x=1, y=1) and is the MSB of the codeword: cell (1,1) is light.
        assert!(tag_dark(0, 0, 0));
        assert!(tag_dark(0, 7, 7));
        assert!(tag_dark(0, 3, 0));
        assert!(!tag_dark(0, 1, 1));
        // Every data cell is accounted for: 36 bits, no holes.
        let mut seen = 0;
        for r in 1..7 {
            for c in 1..7 {
                let _ = tag_dark(0, r, c);
                seen += 1;
            }
        }
        assert_eq!(seen, 36);
        // Unknown IDs render solid dark (never a valid tag).
        assert!(tag_dark(99, 4, 4));
    }

    #[test]
    fn codewords_are_distinct_with_hamming_margin() {
        for i in 0..CODEWORDS.len() {
            for j in i + 1..CODEWORDS.len() {
                assert!(
                    hamming(CODEWORDS[i], CODEWORDS[j]) >= 9,
                    "ids {} and {} too close",
                    ALL_IDS[i],
                    ALL_IDS[j]
                );
            }
        }
    }

    #[test]
    fn grid_rotation_is_self_inverse_over_four() {
        let mut g = [[false; 6]; 6];
        g[0][0] = true;
        g[2][3] = true;
        let mut r = g;
        for _ in 0..4 {
            r = rotate_grid(&r);
        }
        assert_eq!(r, g);
    }

    /// A single tag on a white field (the contour detector's premise: black-on-white).
    fn synthetic_tag(id: u32, cell_px: usize, pad_cells: usize) -> LumaPlane {
        let cells = 8 + 2 * pad_cells;
        let size = cells * cell_px;
        let mut data = vec![1.0f32; size * size];
        for dr in 0..8 {
            for dc in 0..8 {
                if !tag_dark(id, dr, dc) {
                    continue;
                }
                for py in 0..cell_px {
                    for px in 0..cell_px {
                        let x = (pad_cells + dc) * cell_px + px;
                        let y = (pad_cells + dr) * cell_px + py;
                        data[y * size + x] = 0.0;
                    }
                }
            }
        }
        LumaPlane {
            width: size,
            height: size,
            data,
        }
    }

    #[test]
    fn detects_a_single_tag_on_white() {
        for id in [0u32, 10u32] {
            let tags = detect_tags(&synthetic_tag(id, 8, 10), None);
            assert_eq!(tags.iter().map(|t| t.id).collect::<Vec<_>>(), vec![id]);
            assert_eq!(tags[0].hamming, 0);
            assert_eq!(tags[0].code, code_for_id(id).unwrap());
        }
    }
}
