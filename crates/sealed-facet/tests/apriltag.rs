//! Phase 4 AprilTag tracking experiment (sealed-tauri transmission port): v3 layouts paint tag36h11
//! corners, the receiver locks them (seeded sampling off the finder sets) only when the experiment is
//! on, and v3 frames are rejected cleanly with it off. With the experiment off a v2 stream decodes
//! bit-identically to the pre-Phase-4 path.

use sealed_facet::apriltag::{corner_sets_from_tags, detect_tags_seeded, tag_dark};
use sealed_facet::header::APRILTAG_CODEC_VERSION;
use sealed_facet::detect::{GridDetector, grid_homography, grid_sizes_for};
use sealed_facet::glyphs::glyph_tiles;
use sealed_facet::grid::{FrameIdentity, PIC_BG, PIC_GRAY_BASE, PIC_WHITE, calibration_picture};
use sealed_facet::header::{FrameHeader, encode_frame_header_version};
use sealed_facet::layout::{grid_layout_tagged, grid_layout_version};
use sealed_facet::palette::{
    BACKGROUND, GRAY_RAMP, WHITE, encode_linear8, linear, linear_background, linear_white,
    palette_for,
};
use sealed_facet::receiver::GridDecoder;
use sealed_facet::types::{FrameType, GridTier, RgbaImage};

/// Renders a cell picture to RGBA, mirroring `renderPicture` in `packages/core/src/facet/render.ts`
/// (copied from `tests/codec_v2.rs`): square image, background #0B0908, integer cell size, grid centered,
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

/// One rendered frame of a tier/version stream: (header, picture, expected header ∥ payload bytes).
fn build_frame(
    tier: GridTier,
    version: u8,
    tag_code: u8,
    r#type: FrameType,
    payload: &[u8],
    stream_id: [u8; 4],
) -> (Vec<u8>, Vec<i16>, Vec<u8>) {
    let layout = grid_layout_tagged(tier, version, tag_code);
    let header = FrameHeader {
        version,
        tier: tier as u8,
        r#type,
        r#loop: false,
        signed: false,
        stream_id,
        sbn: 0,
        esi: 0,
    };
    let bytes = encode_frame_header_version(&header, payload, version)
        .expect("header encodes")
        .to_vec();
    let id = FrameIdentity {
        stream_id,
        tier,
        r#type,
        sbn: 0,
        esi: 0,
    };
    let pic = if r#type == FrameType::Calibration {
        calibration_picture(layout, &bytes).expect("calibration picture")
    } else {
        panic!("this helper builds calibration frames only");
    };
    let _ = id;
    let mut expected = bytes.clone();
    expected.extend_from_slice(payload);
    (bytes, pic, expected)
}

#[test]
fn v3_layout_paints_tag_corners() {
    for (code, want_ids) in [(0u8, [0u32, 1, 2, 3]), (1u8, [10u32, 11, 12, 13])] {
        let l = grid_layout_tagged(GridTier::T1, APRILTAG_CODEC_VERSION, code);
        assert_eq!(l.version, 3);
        assert_eq!(l.tag_code, code);
        assert_eq!(l.tag_ids, want_ids);
        assert_eq!(l.n, 120, "v3 shares the v2 grid size");
        // The corner zones read as the tag pattern: anchor_light = !tag_dark per cell.
        let origins = [[0, 0], [112, 0], [112, 112], [0, 112]];
        for (corner, [ox, oy]) in origins.into_iter().enumerate() {
            for ay in 0..8 {
                for ax in 0..8 {
                    let idx = (oy + ay) * l.n + ox + ax;
                    assert_eq!(
                        l.anchor_light[idx],
                        u8::from(!tag_dark(want_ids[corner], ay, ax)),
                        "code {code} corner {corner} cell ({ax},{ay})"
                    );
                }
            }
        }
        // Mid-edge anchors stay: v3 keeps the v2 mids.
        assert_eq!(l.mid_centers.len(), 4);
    }
    // v2 is unchanged: plain band anchors, no tag ids.
    let v2 = grid_layout_version(GridTier::T1, 2);
    assert_eq!(v2.tag_ids, [0, 0, 0, 0]);
    assert_eq!(v2.mid_centers.len(), 4);
}

#[test]
fn seeded_sampling_finds_all_four_tags_on_a_clean_v3_render() {
    let stream_id = [1u8, 2, 3, 4];
    let (_bytes, pic, _expected) = build_frame(
        GridTier::T1,
        APRILTAG_CODEC_VERSION,
        0,
        FrameType::Calibration,
        &[],
        stream_id,
    );
    let size_px = 600usize;
    let rgba = render_picture(&pic, 120, 1, size_px);
    let mut det = GridDetector::new();
    let sets = det.detect(&RgbaImage::new(size_px, size_px, &rgba));
    assert!(!sets.is_empty(), "finder finds sets on a clean v3 render");
    let luma = det.luma.as_ref().expect("luma plane kept");
    let mut all_tags = 0usize;
    let mut seen_ids: Vec<(u32, u8)> = Vec::new();
    // The finder returns the same geometry in all four rotations; dedupe tag ids across sets.
    for set in &sets {
        for n in grid_sizes_for(set) {
            let Some(h0) = grid_homography(set, n, luma, APRILTAG_CODEC_VERSION) else {
                continue;
            };
            let tags = detect_tags_seeded(luma, set, n, Some(h0));
            if !tags.is_empty() {
                assert!(
                    tags.iter().all(|t| t.hamming == 0),
                    "clean render samples all tags at hamming 0"
                );
                for t in &tags {
                    let key = (t.id, t.code);
                    if !seen_ids.contains(&key) {
                        seen_ids.push(key);
                        all_tags += 1;
                    }
                }
                break;
            }
        }
    }
    assert_eq!(all_tags, 4, "all four corner tags sampled");
    seen_ids.sort_unstable();
    assert_eq!(seen_ids, vec![(0, 0), (1, 0), (2, 0), (3, 0)]);
    let tag_sets = corner_sets_from_tags(
        &sets
            .iter()
            .flat_map(|set| {
                grid_sizes_for(set).into_iter().filter_map(|n| {
                    grid_homography(set, n, luma, APRILTAG_CODEC_VERSION)
                        .map(|h0| detect_tags_seeded(luma, set, n, Some(h0)))
                })
            })
            .flatten()
            .collect::<Vec<_>>(),
        det.mid_clusters(),
    );
    assert_eq!(tag_sets.len(), 1, "one tag corner set");
    assert_eq!(tag_sets[0].version, 3);
    assert_eq!(tag_sets[0].tag_code, 0);
}

#[test]
fn native_decodes_v3_calibration_frame_with_apriltag_on() {
    let stream_id = [1u8, 2, 3, 4];
    let (_bytes, pic, expected) = build_frame(
        GridTier::T1,
        APRILTAG_CODEC_VERSION,
        0,
        FrameType::Calibration,
        &[],
        stream_id,
    );
    let size_px = 600usize;
    let rgba = render_picture(&pic, 120, 1, size_px);
    let mut dec = GridDecoder::new(1 << GridTier::T1 as u8).expect("decoder");
    dec.set_apriltag(true);
    let frames = dec
        .push(&RgbaImage::new(size_px, size_px, &rgba))
        .to_vec();
    assert_eq!(frames.len(), 1, "v3 calibration frame decodes with the experiment on");
    assert_eq!(frames[0], expected);
    assert_eq!(
        dec.last_metrics().track_source,
        Some(1),
        "lock reported as AprilTag (source 1)"
    );
}

#[test]
fn v3_rejected_cleanly_with_apriltag_off() {
    let stream_id = [1u8, 2, 3, 4];
    let (_bytes, pic, _expected) = build_frame(
        GridTier::T1,
        APRILTAG_CODEC_VERSION,
        0,
        FrameType::Calibration,
        &[],
        stream_id,
    );
    let size_px = 600usize;
    let rgba = render_picture(&pic, 120, 1, size_px);
    let mut dec = GridDecoder::new(1 << GridTier::T1 as u8).expect("decoder");
    assert!(!dec.apriltag(), "experiment defaults off");
    let frames = dec
        .push(&RgbaImage::new(size_px, size_px, &rgba))
        .to_vec();
    assert_eq!(frames.len(), 0, "v3 frame rejected with the experiment off");
}

#[test]
fn experiment_off_is_bit_identical_for_v2() {
    let stream_id = [0x11u8, 0x22, 0x33, 0x44];
    let layout = grid_layout_version(GridTier::T1, 2);
    let payload: Vec<u8> = (0..layout.symbol_size)
        .map(|i| (i.wrapping_mul(7).wrapping_add(3)) as u8)
        .collect();
    let (cal_bytes, cal_pic, cal_expected) = build_frame(
        GridTier::T1,
        2,
        0,
        FrameType::Calibration,
        &[],
        stream_id,
    );
    let (data_bytes, data_pic, data_expected) = {
        let layout = grid_layout_version(GridTier::T1, 2);
        let header = FrameHeader {
            version: 2,
            tier: 1,
            r#type: FrameType::Data,
            r#loop: false,
            signed: false,
            stream_id,
            sbn: 0,
            esi: 0,
        };
        let bytes = encode_frame_header_version(&header, &payload, 2)
            .expect("header encodes")
            .to_vec();
        let id = FrameIdentity {
            stream_id,
            tier: GridTier::T1,
            r#type: FrameType::Data,
            sbn: 0,
            esi: 0,
        };
        let pic = sealed_facet::grid::data_picture(layout, &bytes, &id, &payload)
            .expect("data picture");
        let mut expected = bytes.clone();
        expected.extend_from_slice(&payload);
        (bytes, pic, expected)
    };
    let _ = (cal_bytes, data_bytes);
    let cal_rgba = render_picture(&cal_pic, 120, 1, 600);
    let data_rgba = render_picture(&data_pic, 120, 1, 600);
    let mut off = GridDecoder::new(1 << GridTier::T1 as u8).expect("decoder");
    let mut on = GridDecoder::new(1 << GridTier::T1 as u8).expect("decoder");
    on.set_apriltag(true);
    for (label, rgba) in [("calibration", &cal_rgba), ("data", &data_rgba)] {
        let img = RgbaImage::new(600, 600, rgba);
        let a = off.push(&img).to_vec();
        let b = on.push(&img).to_vec();
        assert_eq!(a, b, "v2 {label} frame: experiment on == off");
        assert_eq!(
            off.last_metrics().track_source,
            on.last_metrics().track_source,
            "v2 {label} frame: same track source"
        );
    }
    assert_eq!(
        off.last_metrics().zero_tile_streak,
        on.last_metrics().zero_tile_streak
    );
    let _ = (cal_expected, data_expected);
}
