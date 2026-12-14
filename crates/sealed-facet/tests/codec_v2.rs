//! Codec v2 (ADR-0025) parity and end to end: v2 layouts, calibration and refine points against the
//! TypeScript-generated vectors (`layout-v2-t*.json`, `calibration-v2-t*.json`, `refine-v2-t*.json`), header
//! versioning (bytes cross-checked against the TypeScript encoder), the eight-point homography fit, mid
//! detection and the mid-only fallback, and native decode of deterministically rendered v2 captures — with v1
//! frames still decoding through the same native path.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;

use sealed_facet::detect::{GridDetector, grid_homography, grid_sizes_for};
use sealed_facet::glyphs::glyph_tiles;
use sealed_facet::grid::{
    FrameIdentity, PIC_BG, PIC_GRAY_BASE, PIC_WHITE, calibration_picture, data_picture,
};
use sealed_facet::header::{
    CODEC_VERSION, FrameHeader, HeaderError, LEGACY_CODEC_VERSION, encode_frame_header,
    encode_frame_header_version, parse_frame_header,
};
use sealed_facet::homography::{homography_from_4, homography_from_points, project};
use sealed_facet::layout::{
    calibration_layout_version, grid_layout, grid_layout_version, grid_tier_for_size,
    mid_center_points,
};
use sealed_facet::palette::{
    BACKGROUND, GRAY_RAMP, WHITE, encode_linear8, linear, linear_background, linear_white,
    palette_for,
};
use sealed_facet::receiver::GridDecoder;
use sealed_facet::refine::{anchor_points, refine_points};
use sealed_facet::types::{FrameType, GridTier, Homography, RgbaImage, grid_version_for_size};

fn vectors_dir() -> String {
    format!("{}/tests/vectors", env!("CARGO_MANIFEST_DIR"))
}

fn load<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let path = format!("{}/{name}.json", vectors_dir());
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {name}.json: {e}"))
}

fn b64(s: &str) -> Vec<u8> {
    STANDARD.decode(s).expect("valid base64")
}

fn b64_f64(s: &str) -> Vec<f64> {
    b64(s)
        .chunks_exact(8)
        .map(|c| f64::from_le_bytes(c.try_into().expect("8 bytes")))
        .collect()
}

fn b64_i16(s: &str) -> Vec<i16> {
    b64(s)
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes(c.try_into().expect("2 bytes")))
        .collect()
}

fn b64_u16(s: &str) -> Vec<u16> {
    b64(s)
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes(c.try_into().expect("2 bytes")))
        .collect()
}

fn digits(s: &str) -> Vec<u8> {
    s.bytes().map(|b| b - b'0').collect()
}

fn tier(t: u8) -> GridTier {
    GridTier::from_u8(t).expect("grid tier")
}

fn fnv(a: &[u8]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &b in a {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

fn assert_rel(a: &[f64], b: &[f64], rel: f64, what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: length");
    for (i, (x, y)) in a.iter().zip(b).enumerate() {
        if x.is_nan() && y.is_nan() {
            continue;
        }
        let tol = rel * x.abs().max(y.abs()).max(1.0);
        assert!((x - y).abs() <= tol, "{what}[{i}]: {x} vs {y}");
    }
}

fn assert_abs(a: &[f64], b: &[f64], tol: f64, what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: length");
    for (i, (x, y)) in a.iter().zip(b).enumerate() {
        if x.is_nan() && y.is_nan() {
            continue;
        }
        assert!((x - y).abs() <= tol, "{what}[{i}]: {x} vs {y}");
    }
}

// --------------------------------------------------------------------------- layout v2

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayoutVec {
    tier: u8,
    n: usize,
    kind: String,
    anchor_light: String,
    header_top: Vec<u32>,
    header_bottom: Vec<u32>,
    data_order: String,
    anchor_centers: Vec<[f64; 2]>,
    mid_centers: Vec<[f64; 2]>,
    bits_per_cell: u8,
    codewords: usize,
    cells_used: usize,
    stream_bytes: usize,
    systematic_bytes: usize,
    symbol_size: usize,
}

#[derive(Deserialize)]
struct PosVec {
    codeword: usize,
    position: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayoutVectors {
    #[serde(rename = "QUIET_CELLS")]
    quiet_cells: usize,
    #[serde(rename = "ANCHOR_CELLS")]
    anchor_cells: usize,
    #[serde(rename = "ANCHOR_BANDS")]
    anchor_bands: [[u8; 4]; 4],
    interior_runs: Vec<Vec<u32>>,
    #[serde(rename = "ANCHOR_INTERIOR_RUNS")]
    anchor_interior_runs: Vec<Vec<u32>>,
    #[serde(rename = "ANCHOR_QUIET_SIDES")]
    anchor_quiet_sides: [[i8; 2]; 4],
    grid_tier_for_size: Vec<Vec<u8>>,
    stream_position: Vec<PosVec>,
    cells_of_byte: Vec<[usize; 2]>,
    layout: LayoutVec,
    stream: String,
    cells: String,
    back_equals_stream: bool,
    noisy_back_hash: u32,
}

#[test]
fn layout_v2_matches_typescript() {
    use sealed_facet::layout::{
        ANCHOR_BANDS, ANCHOR_CELLS, ANCHOR_INTERIOR_RUNS, ANCHOR_QUIET_SIDES, QUIET_CELLS,
        anchor_interior_runs, cells_of_byte, cells_to_stream, stream_position, stream_to_cells,
    };
    use sealed_facet::random::Xorshift32;
    for t in [1u8, 2, 3] {
        let v: LayoutVectors = load(&format!("layout-v2-t{t}"));
        assert_eq!(QUIET_CELLS, v.quiet_cells);
        assert_eq!(ANCHOR_CELLS, v.anchor_cells);
        assert_eq!(ANCHOR_BANDS, v.anchor_bands);
        for (c, runs) in ANCHOR_INTERIOR_RUNS.iter().enumerate() {
            assert_eq!(anchor_interior_runs(c), v.interior_runs[c]);
            assert_eq!(*runs, v.anchor_interior_runs[c].as_slice());
        }
        assert_eq!(ANCHOR_QUIET_SIDES, v.anchor_quiet_sides);
        for (i, n) in [0usize, 112, 144, 100].iter().enumerate() {
            let got: Vec<u8> = grid_tier_for_size(*n).iter().map(|t| *t as u8).collect();
            assert_eq!(got, v.grid_tier_for_size[i]);
        }
        // The v2 sizes identify their tiers too (palette tiers share the 120/152 grids, codec v4).
        assert_eq!(
            grid_tier_for_size(120)
                .iter()
                .map(|t| *t as u8)
                .collect::<Vec<_>>(),
            vec![1, 2, 6]
        );
        assert_eq!(
            grid_tier_for_size(152)
                .iter()
                .map(|t| *t as u8)
                .collect::<Vec<_>>(),
            vec![3, 7, 8]
        );
        assert_eq!(grid_version_for_size(112, None), Some(1));
        assert_eq!(grid_version_for_size(144, None), Some(1));
        assert_eq!(grid_version_for_size(120, None), Some(2));
        assert_eq!(grid_version_for_size(152, None), Some(2));
        assert_eq!(grid_version_for_size(100, None), None);
        // Phase 4: the header version nibble is the authority for v2 vs v3 (same grid sizes).
        assert_eq!(grid_version_for_size(120, Some(2)), Some(2));
        assert_eq!(grid_version_for_size(120, Some(3)), Some(3));
        assert_eq!(grid_version_for_size(152, Some(3)), Some(3));
        assert_eq!(grid_version_for_size(112, Some(1)), Some(1));
        assert_eq!(grid_version_for_size(112, Some(3)), None);
        assert_eq!(grid_version_for_size(120, Some(1)), None);

        let l = grid_layout_version(tier(t), 2);
        let e = &v.layout;
        assert_eq!(l.version, 2);
        assert_eq!(l.tier as u8, e.tier);
        assert_eq!(l.n, e.n);
        assert_eq!(l.kind, digits(&e.kind), "kind");
        assert_eq!(l.anchor_light, digits(&e.anchor_light), "anchor_light");
        assert_eq!(l.header_top, e.header_top);
        assert_eq!(l.header_bottom, e.header_bottom);
        let order: Vec<u32> = b64_u16(&e.data_order).into_iter().map(u32::from).collect();
        assert_eq!(l.data_order, order, "data_order");
        assert_eq!(l.anchor_centers.to_vec(), e.anchor_centers);
        assert_eq!(l.mid_centers, e.mid_centers, "mid_centers");
        assert_eq!(l.mid_centers, mid_center_points(l.n).to_vec());
        assert_eq!(l.bits_per_cell, e.bits_per_cell);
        assert_eq!(l.codewords, e.codewords);
        assert_eq!(l.cells_used, e.cells_used);
        assert_eq!(l.stream_bytes, e.stream_bytes);
        assert_eq!(l.systematic_bytes, e.systematic_bytes);
        assert_eq!(l.symbol_size, e.symbol_size);
        assert!(
            std::ptr::eq(l, grid_layout(tier(t))),
            "grid_layout defaults to v2"
        );
        assert!(std::ptr::eq(l, grid_layout_version(tier(t), 2)));

        let stream = b64(&v.stream);
        let cells = stream_to_cells(&stream, l, &mut Xorshift32::new(77));
        assert_eq!(cells, b64(&v.cells), "stream_to_cells");
        let back = cells_to_stream(&cells, l);
        assert_eq!(back == stream, v.back_equals_stream);
        let mask = (1u8 << l.bits_per_cell) - 1;
        let noisy: Vec<u8> = cells.iter().map(|&c| c.wrapping_add(1) & mask).collect();
        assert_eq!(fnv(&cells_to_stream(&noisy, l)), v.noisy_back_hash);
        // cellsUsed fits the v2 data order with room to spare (ADR-0025 capacity table).
        assert!(l.cells_used <= l.data_order.len());
        for (i, j) in [0usize, 1, 34, 35, 36, 1000, 8924].iter().enumerate() {
            let p = stream_position(*j, l.codewords);
            assert_eq!(
                (p.codeword, p.position),
                (v.stream_position[i].codeword, v.stream_position[i].position)
            );
        }
        for (i, j) in [0usize, 1, 2, 3, 100, 8924].iter().enumerate() {
            assert_eq!(
                cells_of_byte(*j, l.bits_per_cell as usize),
                v.cells_of_byte[i]
            );
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CalVectors {
    #[serde(rename = "RAMP_PATCH")]
    ramp_patch: usize,
    symbols: String,
    ramp: String,
    ramp_centers: Vec<RampCenterVec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RampCenterVec {
    cell: usize,
    level: usize,
}

#[test]
fn calibration_v2_matches_typescript() {
    use sealed_facet::layout::RAMP_PATCH;
    for t in [1u8, 2, 3] {
        let v: CalVectors = load(&format!("calibration-v2-t{t}"));
        let cal = calibration_layout_version(tier(t), 2);
        assert_eq!(RAMP_PATCH, v.ramp_patch);
        assert_eq!(cal.symbols, b64_i16(&v.symbols), "symbols");
        assert_eq!(
            cal.ramp,
            b64(&v.ramp)
                .into_iter()
                .map(|b| b as i8)
                .collect::<Vec<_>>(),
            "ramp"
        );
        let centers: Vec<(usize, usize)> =
            cal.ramp_centers.iter().map(|r| (r.cell, r.level)).collect();
        let expected: Vec<(usize, usize)> =
            v.ramp_centers.iter().map(|r| (r.cell, r.level)).collect();
        assert_eq!(centers, expected);
        // The v1 calibration layout is a different object with the v1 grid size.
        assert_ne!(
            calibration_layout_version(tier(t), 1).symbols.len(),
            cal.symbols.len()
        );
    }
}

// --------------------------------------------------------------------------- refine v2

#[derive(Deserialize)]
struct PointsVec {
    count: usize,
    xy8: String,
    pred: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StripsVec {
    bits: String,
    count: usize,
    extra: usize,
    every: usize,
    xy8: String,
    pred: String,
    prefix_same: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigmaVec {
    sigma: f64,
    count: usize,
    first: Vec<f64>,
    sum_pred: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefineVectors {
    tier: u8,
    n: usize,
    sigma: f64,
    anchors: PointsVec,
    cached: bool,
    same_as_direct: bool,
    strips: StripsVec,
    sigmas: Vec<SigmaVec>,
}

fn xy_of(xy8: &str) -> Vec<f64> {
    b64_i16(xy8).iter().map(|&v| v as f64 / 8.0).collect()
}

#[test]
fn refine_v2_matches_typescript() {
    use std::sync::Arc;
    for t in [GridTier::T1, GridTier::T2, GridTier::T3] {
        let v: RefineVectors = load(&format!("refine-v2-t{}", t as u8));
        assert_eq!(v.tier, t as u8);
        let layout = grid_layout_version(t, 2);
        assert_eq!(layout.n, v.n);
        let a = anchor_points(layout, v.sigma);
        // The mid-edge anchors add sample regions, so v2 has strictly more anchor points than v1.
        assert!(a.pred.len() > anchor_points(grid_layout_version(t, 1), v.sigma).pred.len());
        assert_eq!(a.pred.len(), v.anchors.count, "anchor point count");
        assert_eq!(a.xy.len(), 2 * v.anchors.count);
        assert_abs(&a.xy, &xy_of(&v.anchors.xy8), 0.0, "anchor xy");
        assert_abs(&a.pred, &b64_f64(&v.anchors.pred), 0.0, "anchor pred");
        let direct = refine_points(layout, v.sigma, None);
        assert_eq!(
            v.same_as_direct,
            *a == direct,
            "anchorPoints vs refinePoints at the unrounded σ"
        );
        assert_eq!(
            *a,
            refine_points(layout, 0.36, None),
            "anchorPoints equals refinePoints at the rounded σ"
        );
        let a2 = anchor_points(layout, 0.3501);
        assert_eq!(v.cached, Arc::ptr_eq(&a, &a2), "anchorPoints cache");
        let bits = b64(&v.strips.bits);
        let with = refine_points(layout, v.sigma, Some(&bits));
        assert_eq!(with.pred.len(), v.strips.count, "strip point count");
        let base = v.anchors.count;
        assert_eq!(with.pred.len() - base, v.strips.extra);
        let prefix_same = with.pred[..base] == a.pred[..] && with.xy[..2 * base] == a.xy[..];
        assert_eq!(
            prefix_same, v.strips.prefix_same,
            "anchor prefix of the strip points"
        );
        let want_xy = xy_of(&v.strips.xy8);
        let want_pred = b64_f64(&v.strips.pred);
        let mut got_xy = Vec::new();
        let mut got_pred = Vec::new();
        let mut i = base;
        while i < with.pred.len() {
            got_xy.push(with.xy[2 * i]);
            got_xy.push(with.xy[2 * i + 1]);
            got_pred.push(with.pred[i]);
            i += v.strips.every;
        }
        assert_abs(&got_xy, &want_xy, 0.0, "strip xy");
        assert_abs(&got_pred, &want_pred, 0.0, "strip pred");
        for s in &v.sigmas {
            let p = refine_points(layout, s.sigma, None);
            assert_eq!(p.pred.len(), s.count, "σ={} count", s.sigma);
            assert_rel(
                &p.pred[..s.first.len()],
                &s.first,
                1e-12,
                &format!("σ={} first", s.sigma),
            );
            let sum: f64 = p.pred.iter().sum();
            assert_rel(&[sum], &[s.sum_pred], 1e-12, &format!("σ={} sum", s.sigma));
        }
    }
}

// --------------------------------------------------------------------------- header v2

#[test]
fn header_v2_matches_typescript_bytes() {
    let payload = b"hello".to_vec();
    let h = FrameHeader {
        version: 2,
        tier: 1,
        r#type: FrameType::Data,
        r#loop: false,
        signed: false,
        stream_id: [1, 2, 3, 4],
        sbn: 0,
        esi: 0,
    };
    // Bytes produced by the TypeScript encoder for exactly this header + payload.
    let want_v2: [u8; 12] = [
        0xf2, 0x28, 0x01, 0x02, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00, 0x75, 0x3a,
    ];
    let want_v1: [u8; 12] = [
        0xf1, 0x28, 0x01, 0x02, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00, 0x76, 0x0f,
    ];
    assert_eq!(encode_frame_header(&h, &payload).unwrap(), want_v2);
    assert_eq!(
        encode_frame_header_version(&h, &payload, 2).unwrap(),
        want_v2
    );
    assert_eq!(
        encode_frame_header_version(&h, &payload, 1).unwrap(),
        want_v1
    );
    // Phase 4: version 3 (AprilTag) encodes — the version nibble is the v2/v3 distinguisher.
    let v3 = encode_frame_header_version(&h, &payload, 3).expect("v3 header encodes");
    assert_eq!(v3[0], 0xf3);
    assert_eq!(v3[1..10], want_v2[1..10]);
    let parsed_v3 = parse_frame_header(&v3).expect("v3 header parses");
    assert_eq!(parsed_v3.version, 3);
    assert_eq!(parsed_v3.stream_id, [1, 2, 3, 4]);
    // Codec v4 (Quad/FEC port): widened byte-1 tier field; version 5 is still out of range.
    let v4 = encode_frame_header_version(&h, &payload, 4).expect("v4 header encodes");
    assert_eq!(v4[0], 0xf4);
    assert_eq!(v4[1], (h.tier << 4) | (2 << 2));
    assert_eq!(v4[2..10], want_v2[2..10]);
    let parsed_v4 = parse_frame_header(&v4).expect("v4 header parses");
    assert_eq!(parsed_v4.version, 4);
    assert_eq!(parsed_v4.tier, h.tier);
    assert_eq!(
        encode_frame_header_version(&h, &payload, 5),
        Err(HeaderError::VersionOutOfRange)
    );
    assert_eq!(CODEC_VERSION, 2);
    assert_eq!(LEGACY_CODEC_VERSION, 1);
    let parsed = parse_frame_header(&want_v2).expect("v2 header parses");
    assert_eq!(parsed.version, 2);
    assert_eq!(
        parsed,
        FrameHeader {
            version: 2,
            ..h.clone()
        }
    );
    assert_eq!(parse_frame_header(&want_v1).unwrap().version, 1);
    // Version 3 parses (Phase 4): the header nibble carries it, and the receiver — not the parser —
    // decides whether a v3 frame is acceptable (experiment off ⇒ rejected cleanly, never misdecoded).
    let mut v3bytes = want_v2;
    v3bytes[0] = 0xf3;
    assert_eq!(parse_frame_header(&v3bytes).unwrap().version, 3);
    // Version 4 parses under the widened byte-1 layout (Quad/FEC port); an unknown version (5)
    // is rejected, not silently misread. Old receivers reject v4 by this nibble before byte 1.
    let mut v4bytes = want_v2;
    v4bytes[0] = 0xf4;
    assert_eq!(parse_frame_header(&v4bytes).unwrap().version, 4);
    let mut bad = want_v2;
    bad[0] = 0xf5;
    assert_eq!(parse_frame_header(&bad), None);
}

// --------------------------------------------------------------------------- homography

#[test]
fn homography_from_points_matches_four_point_fit_and_fits_eight() {
    // Four points: the least-squares fit reduces to the exact four-point fit.
    let src = [[4.0, 4.0], [108.0, 4.0], [108.0, 108.0], [4.0, 108.0]];
    let dst = [
        [155.6, 232.2],
        [730.8, 159.2],
        [853.1, 730.0],
        [274.7, 813.0],
    ];
    let h4 = homography_from_4(&src, &dst).expect("four-point fit");
    let hn = homography_from_points(&src, &dst).expect("least-squares fit");
    assert_rel(&h4, &hn, 1e-12, "four-point agreement");
    // Eight points through a known homography: the fit recovers it (corners + mids of a 120 grid).
    let truth: Homography = [3.0, 0.2, 50.0, -0.1, 3.2, 40.0, 0.0004, -0.0002, 1.0];
    let mut src8: Vec<[f64; 2]> = vec![[4.0, 4.0], [116.0, 4.0], [116.0, 116.0], [4.0, 116.0]];
    src8.extend_from_slice(&mid_center_points(120));
    let dst8: Vec<[f64; 2]> = src8.iter().map(|&[x, y]| project(&truth, x, y)).collect();
    let fit = homography_from_points(&src8, &dst8).expect("eight-point fit");
    for (s, d) in src8.iter().zip(&dst8) {
        let got = project(&fit, s[0], s[1]);
        assert_rel(&got, d, 1e-9, "eight-point reprojection");
    }
}

// --------------------------------------------------------------------------- render + decode

/// Renders a cell picture (see `grid.rs` PIC_* codes) to RGBA, mirroring `renderPicture` in
/// `packages/core/src/facet/render.ts`: square image, background #0B0908, integer cell size, grid centered,
/// glyph coverage composited in linear light over the palette color.
fn render_picture(pic: &[i16], n: usize, tier: u8, size_px: usize) -> Vec<u8> {
    let cell = size_px / (n + 4);
    assert!(cell >= 1, "sizePx too small for a {n}-cell grid");
    let mut data = vec![0u8; size_px * size_px * 4];
    for i in 0..size_px * size_px {
        data[i * 4] = BACKGROUND[0];
        data[i * 4 + 1] = BACKGROUND[1];
        data[i * 4 + 2] = BACKGROUND[2];
        data[i * 4 + 3] = 255;
    }
    let origin = (size_px - n * cell) / 2;
    let pal = palette_for(tier);
    let lin: Vec<[f32; 3]> = pal.iter().map(|&c| linear(c)).collect();
    let tiles = glyph_tiles(cell, pal.len()).expect("glyph tiles");
    let bg = linear_background();
    let wh = linear_white();
    for cy in 0..n {
        for cx in 0..n {
            let v = pic[cy * n + cx];
            if v == PIC_BG {
                continue;
            }
            let x0 = origin + cx * cell;
            let y0 = origin + cy * cell;
            if v >= 0 {
                let shape = (v % 16) as usize;
                let color = (v / 16) as usize;
                let tile = &tiles[shape];
                for py in 0..cell {
                    for px in 0..cell {
                        let cov = tile[py * cell + px] as f64;
                        let o = ((y0 + py) * size_px + x0 + px) * 4;
                        for ch in 0..3 {
                            data[o + ch] = encode_linear8(
                                bg[ch] as f64 + (lin[color][ch] as f64 - bg[ch] as f64) * cov,
                            );
                        }
                    }
                }
            } else {
                let rgb: [u8; 3] = if v == PIC_WHITE {
                    WHITE
                } else {
                    let f = GRAY_RAMP[(PIC_GRAY_BASE - v) as usize];
                    [
                        encode_linear8(bg[0] as f64 + (wh[0] as f64 - bg[0] as f64) * f),
                        encode_linear8(bg[1] as f64 + (wh[1] as f64 - bg[1] as f64) * f),
                        encode_linear8(bg[2] as f64 + (wh[2] as f64 - bg[2] as f64) * f),
                    ]
                };
                for py in 0..cell {
                    for px in 0..cell {
                        let o = ((y0 + py) * size_px + x0 + px) * 4;
                        data[o] = rgb[0];
                        data[o + 1] = rgb[1];
                        data[o + 2] = rgb[2];
                    }
                }
            }
        }
    }
    data
}

fn rot90(w: usize, h: usize, data: &[u8]) -> (usize, usize, Vec<u8>) {
    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let src = (y * w + x) * 4;
            let nx = h - 1 - y;
            let ny = x;
            let dst = (ny * h + nx) * 4;
            out[dst..dst + 4].copy_from_slice(&data[src..src + 4]);
        }
    }
    (h, w, out)
}

/// One rendered frame of a tier/version stream: (header, picture, expected header ∥ payload bytes).
fn build_frame(
    tier: GridTier,
    version: u8,
    r#type: FrameType,
    sbn: u8,
    esi: u32,
    payload: &[u8],
    stream_id: [u8; 4],
) -> (Vec<u8>, Vec<i16>, Vec<u8>) {
    let layout = grid_layout_version(tier, version);
    let header = FrameHeader {
        version,
        tier: tier as u8,
        r#type,
        r#loop: false,
        signed: false,
        stream_id,
        sbn,
        esi,
    };
    let bytes = encode_frame_header_version(&header, payload, version)
        .expect("header encodes")
        .to_vec();
    let id = FrameIdentity {
        stream_id,
        tier,
        r#type,
        sbn,
        esi,
    };
    let pic = if r#type == FrameType::Calibration {
        calibration_picture(layout, &bytes).expect("calibration picture")
    } else {
        data_picture(layout, &bytes, &id, payload).expect("data picture")
    };
    let mut expected = bytes.clone();
    expected.extend_from_slice(payload);
    (bytes, pic, expected)
}

fn payload_bytes(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| (i.wrapping_mul(7).wrapping_add(3)) as u8)
        .collect()
}

#[test]
fn native_decodes_v2_captures_and_v1_captures() {
    let stream_id = [0x11u8, 0x22, 0x33, 0x44];
    for (tier, version, size_px) in [
        (GridTier::T1, 2u8, 600usize),
        (GridTier::T3, 2u8, 760usize),
        (GridTier::T1, 1u8, 600usize),
    ] {
        let layout = grid_layout_version(tier, version);
        let n = layout.n;
        let payload = payload_bytes(layout.symbol_size);
        let (cal_header, cal_pic, cal_expected) =
            build_frame(tier, version, FrameType::Calibration, 0, 0, &[], stream_id);
        let (data_header, data_pic, data_expected) =
            build_frame(tier, version, FrameType::Data, 0, 0, &payload, stream_id);
        assert_eq!(cal_header[0] >> 4, 0xf);
        assert_eq!(cal_header[0] & 0xf, version);
        assert_eq!(data_header[0] & 0xf, version);
        let cal_rgba = render_picture(&cal_pic, n, tier as u8, size_px);
        let data_rgba = render_picture(&data_pic, n, tier as u8, size_px);

        // Detection: on v2 all four mids attach and sit on the projected true mid centers.
        let mut det = GridDetector::new();
        let sets = det.detect(&RgbaImage::new(size_px, size_px, &data_rgba));
        assert!(!sets.is_empty(), "tier {tier:?} v{version}: no corner sets");
        let set = &sets[0];
        assert_eq!(
            grid_sizes_for(set).first(),
            Some(&n),
            "sizes for tier {tier:?} v{version}"
        );
        if version == 2 {
            assert_eq!(
                set.mids.iter().filter(|m| m.is_some()).count(),
                4,
                "tier {tier:?} v2: all four mids attached"
            );
            let luma = det.luma.as_ref().expect("luma plane kept");
            let h = grid_homography(set, n, luma, 2).expect("v2 homography");
            for i in 0..4 {
                let detected = set.mids[i].expect("mid present");
                let [mx, my] = mid_center_points(n)[i];
                let truth = project(&h, mx, my);
                let err = ((detected[0] - truth[0]).powi(2) + (detected[1] - truth[1]).powi(2))
                    .sqrt()
                    / set.unit;
                assert!(err < 1.0, "mid {i} off by {err:.2} cells");
            }
        }

        // Full native decode: calibration frame first, then the data frame.
        let mut dec = GridDecoder::new(1 << tier as u8).expect("decoder");
        let frames = dec
            .push(&RgbaImage::new(size_px, size_px, &cal_rgba))
            .to_vec();
        assert_eq!(
            frames.len(),
            1,
            "tier {tier:?} v{version}: calibration frame"
        );
        assert_eq!(frames[0], cal_expected, "calibration bytes");
        let frames = dec
            .push(&RgbaImage::new(size_px, size_px, &data_rgba))
            .to_vec();
        assert_eq!(frames.len(), 1, "tier {tier:?} v{version}: data frame");
        assert_eq!(frames[0], data_expected, "data bytes");

        // Rotated 90°: the same two frames still decode.
        let (rw, rh, cal_rot) = rot90(size_px, size_px, &cal_rgba);
        let (_, _, data_rot) = rot90(size_px, size_px, &data_rgba);
        let mut dec = GridDecoder::new(1 << tier as u8).expect("decoder");
        assert_eq!(
            dec.push(&RgbaImage::new(rw, rh, &cal_rot)).len(),
            1,
            "tier {tier:?} v{version}: rotated calibration"
        );
        assert_eq!(
            dec.push(&RgbaImage::new(rw, rh, &data_rot)).to_vec(),
            vec![data_expected.clone()],
            "tier {tier:?} v{version}: rotated data"
        );
    }
}

#[test]
fn native_bounds_v2_frame_from_mids_when_a_corner_is_occluded() {
    let tier = GridTier::T1;
    let version = 2u8;
    let size_px = 600usize;
    let stream_id = [0x51u8, 0x52, 0x53, 0x54];
    let layout = grid_layout_version(tier, version);
    let payload = payload_bytes(layout.symbol_size);
    let (_, cal_pic, _) = build_frame(tier, version, FrameType::Calibration, 0, 0, &[], stream_id);
    let (_, data_pic, data_expected) =
        build_frame(tier, version, FrameType::Data, 0, 0, &payload, stream_id);
    let cal_rgba = render_picture(&cal_pic, layout.n, tier as u8, size_px);
    let mut data_rgba = render_picture(&data_pic, layout.n, tier as u8, size_px);

    let mut det = GridDetector::new();
    let sets = det.detect(&RgbaImage::new(size_px, size_px, &data_rgba));
    assert!(!sets.is_empty());
    let tl = sets[0].points[0];
    let u = sets[0].unit;
    // Paint the TL anchor white in the capture, as a thumb/glare would.
    let half = (4.0 * u).ceil() as i64;
    for y in (tl[1] as i64 - half).max(0)..((tl[1] as i64 + half).min(size_px as i64)) {
        for x in (tl[0] as i64 - half).max(0)..((tl[0] as i64 + half).min(size_px as i64)) {
            let o = ((y as usize) * size_px + x as usize) * 4;
            data_rgba[o] = 255;
            data_rgba[o + 1] = 255;
            data_rgba[o + 2] = 255;
            data_rgba[o + 3] = 255;
        }
    }
    // Re-detection still bounds the frame — from the mids, with all four present.
    let after = det.detect(&RgbaImage::new(size_px, size_px, &data_rgba));
    assert!(!after.is_empty(), "occluded frame still yields a set");
    assert_eq!(
        after[0].mids.iter().filter(|m| m.is_some()).count(),
        4,
        "occluded frame: all four mids attached"
    );
    assert!(grid_sizes_for(&after[0]).contains(&120));

    // And it still decodes natively once calibration was seen.
    let mut dec = GridDecoder::new(1 << tier as u8).expect("decoder");
    assert_eq!(
        dec.push(&RgbaImage::new(size_px, size_px, &cal_rgba)).len(),
        1,
        "calibration before occlusion"
    );
    assert_eq!(
        dec.push(&RgbaImage::new(size_px, size_px, &data_rgba))
            .to_vec(),
        vec![data_expected],
        "occluded data frame decodes via the mids"
    );
}

/// A 1080p-class frame (long side above the detect cap) still decodes. Detection runs on the
/// box-downsampled plane; the luma kept for sampling stays full resolution, and the bytes match.
#[test]
fn native_decodes_a_frame_above_the_detect_cap() {
    let tier = GridTier::T1;
    let version = 2u8;
    let size_px = 600usize;
    let stream_id = [0x61u8, 0x62, 0x63, 0x64];
    let layout = grid_layout_version(tier, version);
    let payload = payload_bytes(layout.symbol_size);
    let (_, cal_pic, cal_expected) =
        build_frame(tier, version, FrameType::Calibration, 0, 0, &[], stream_id);
    let (_, data_pic, data_expected) =
        build_frame(tier, version, FrameType::Data, 0, 0, &payload, stream_id);
    let cal = replicate2(&render_picture(&cal_pic, layout.n, tier as u8, size_px), size_px);
    let data = replicate2(&render_picture(&data_pic, layout.n, tier as u8, size_px), size_px);
    let big = size_px * 2;
    assert!(big > 1024, "fixture must exceed the detect cap");

    let mut det = GridDetector::new();
    let sets = det.detect(&RgbaImage::new(big, big, &data));
    assert!(!sets.is_empty(), "downsampled detection finds the code");
    let luma = det.luma.as_ref().expect("full-resolution luma kept");
    assert_eq!(luma.width, big);
    assert_eq!(luma.height, big);

    let mut dec = GridDecoder::new(1 << tier as u8).expect("decoder");
    assert_eq!(
        dec.push(&RgbaImage::new(big, big, &cal)).to_vec(),
        vec![cal_expected],
        "calibration at 2×"
    );
    assert_eq!(
        dec.push(&RgbaImage::new(big, big, &data)).to_vec(),
        vec![data_expected],
        "data at 2×"
    );
}

/// Pixel-replicate an RGBA image by 2. A 2×2 box average of the result is the original pixel.
fn replicate2(src: &[u8], size: usize) -> Vec<u8> {
    let big = size * 2;
    let mut out = vec![0u8; big * big * 4];
    for y in 0..size {
        for x in 0..size {
            let s = (y * size + x) * 4;
            for dy in 0..2 {
                for dx in 0..2 {
                    let o = ((y * 2 + dy) * big + (x * 2 + dx)) * 4;
                    out[o..o + 4].copy_from_slice(&src[s..s + 4]);
                }
            }
        }
    }
    out
}
