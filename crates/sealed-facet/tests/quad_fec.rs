//! Quad/FEC port (sealed-tauri Mono/Quad/Octal palette modes + negotiated FEC levels, codec v4):
//! header v4 encode/decode, FEC symbol-size math, palette stream roundtrips, and native decode of
//! rendered palette captures at FEC-2 (plus no-decode at a mismatched FEC level).

use sealed_facet::glyphs::glyph_tiles;
use sealed_facet::grid::{
    FrameIdentity, PIC_BG, PIC_GRAY_BASE, PIC_WHITE, calibration_picture, data_picture,
    decode_stream, encode_data_cells, frame_mask,
};
use sealed_facet::header::{
    FrameHeader, QUAD_FEC_CODEC_VERSION, encode_frame_header_version, parse_frame_header,
};
use sealed_facet::layout::{cells_to_stream, grid_layout_fec};
use sealed_facet::palette::{
    BACKGROUND, GRAY_RAMP, WHITE, encode_linear8, linear, linear_background, linear_white,
    palette_for,
};
use sealed_facet::receiver::GridDecoder;
use sealed_facet::types::{FEC_PARITY, FrameType, GridTier, RgbaImage, erasure_ladder, symbol_size_for};

#[test]
fn header_v4_roundtrips_palette_tiers() {
    for tier in [6u8, 7, 8] {
        let h = FrameHeader {
            version: QUAD_FEC_CODEC_VERSION,
            tier,
            r#type: FrameType::Data,
            r#loop: true,
            signed: false,
            stream_id: [1, 2, 3, 4],
            sbn: 2,
            esi: 0x010203,
        };
        let bytes = encode_frame_header_version(&h, &[0u8; 64], QUAD_FEC_CODEC_VERSION)
            .expect("v4 header encodes");
        assert_eq!(bytes[0], 0xf4);
        assert_eq!(bytes[1], (tier << 4) | (2 << 2) | 2);
        let parsed = parse_frame_header(&bytes).expect("v4 header parses");
        assert_eq!(parsed.version, 4);
        assert_eq!(parsed.tier, tier);
        assert_eq!(parsed.r#type, FrameType::Data);
        assert!(parsed.r#loop && !parsed.signed);
        assert_eq!(parsed.sbn, 2);
        assert_eq!(parsed.esi, 0x010203);
        // Palette tiers are invalid under v2.
        assert!(encode_frame_header_version(&h, &[0u8; 64], 2).is_err());
    }
}

#[test]
fn fec_symbol_sizes_and_erasure_budgets() {
    let expected: [(GridTier, [usize; 3]); 6] = [
        (GridTier::T1, [7800, 7240, 6680]),
        (GridTier::T2, [8920, 8280, 7640]),
        (GridTier::T3, [15160, 14072, 12984]),
        (GridTier::T6, [1336, 1240, 1144]),
        (GridTier::T7, [4680, 4344, 4008]),
        (GridTier::T8, [7136, 6624, 6112]),
    ];
    for (tier, sizes) in expected {
        for fec in 0..3u8 {
            assert_eq!(symbol_size_for(tier, fec), sizes[fec as usize], "{tier:?} FEC-{fec}");
        }
    }
    assert_eq!(erasure_ladder(FEC_PARITY[0]), vec![0, 8, 16, 24]);
    assert_eq!(erasure_ladder(FEC_PARITY[1]), vec![0, 8, 16, 24, 32, 40]);
    assert_eq!(erasure_ladder(FEC_PARITY[2]), vec![0, 8, 16, 24, 32, 40, 48, 56]);
}

#[test]
fn palette_stream_roundtrips_every_fec_level() {
    for tier in [GridTier::T6, GridTier::T7, GridTier::T8] {
        for fec in 0..3u8 {
            let layout = grid_layout_fec(tier, QUAD_FEC_CODEC_VERSION, 0, fec);
            assert_eq!(layout.shape_bits, 0);
            assert!(layout.cells_used <= layout.data_order.len());
            let payload: Vec<u8> = (0..layout.symbol_size)
                .map(|i| (i.wrapping_mul(37).wrapping_add(tier as usize * 11 + fec as usize)) as u8)
                .collect();
            let id = FrameIdentity {
                stream_id: [1, 2, 3, 4],
                tier,
                r#type: FrameType::Data,
                sbn: 0,
                esi: 5,
            };
            let cells = encode_data_cells(layout, &id, &payload).expect("encode cells");
            let mask = frame_mask(layout, &id);
            let conf = vec![1.0f32; layout.stream_bytes];
            let out = decode_stream(
                layout,
                &cells_to_stream(&cells, layout),
                &mask.mask,
                &conf,
                None,
                None,
                None,
                None,
            )
            .expect("decode result");
            assert_eq!(out.payload.as_deref(), Some(payload.as_slice()), "{tier:?} FEC-{fec}");
        }
    }
}

/// Renders a cell picture to RGBA, mirroring `render_picture` in tests/codec_v2.rs.
fn render_picture(pic: &[i16], n: usize, tier: u8, size_px: usize) -> Vec<u8> {
    let cell = size_px / (n + 4);
    assert!(cell >= 1);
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

fn build_frame(tier: GridTier, fec: u8, r#type: FrameType, payload: &[u8]) -> (Vec<i16>, Vec<u8>) {
    let layout = grid_layout_fec(tier, QUAD_FEC_CODEC_VERSION, 0, fec);
    let stream_id = [0x21u8, 0x22, 0x23, 0x24];
    let header = FrameHeader {
        version: QUAD_FEC_CODEC_VERSION,
        tier: tier as u8,
        r#type,
        r#loop: false,
        signed: false,
        stream_id,
        sbn: 0,
        esi: 0,
    };
    let bytes = encode_frame_header_version(&header, payload, QUAD_FEC_CODEC_VERSION)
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
        data_picture(layout, &bytes, &id, payload).expect("data picture")
    };
    let mut expected = bytes;
    expected.extend_from_slice(payload);
    (pic, expected)
}

#[test]
fn native_decodes_palette_captures_at_fec2_and_rejects_wrong_fec() {
    for (tier, size_px) in [(GridTier::T6, 760usize), (GridTier::T7, 900), (GridTier::T8, 900)] {
        let layout = grid_layout_fec(tier, QUAD_FEC_CODEC_VERSION, 0, 2);
        let payload: Vec<u8> = (0..layout.symbol_size)
            .map(|i| (i.wrapping_mul(7).wrapping_add(3)) as u8)
            .collect();
        let (cal_pic, cal_expected) = build_frame(tier, 2, FrameType::Calibration, &[]);
        let (data_pic, data_expected) = build_frame(tier, 2, FrameType::Data, &payload);
        let cal_rgba = render_picture(&cal_pic, layout.n, tier as u8, size_px);
        let data_rgba = render_picture(&data_pic, layout.n, tier as u8, size_px);

        let mut dec = GridDecoder::new(1u16 << tier as u8).expect("decoder");
        dec.set_fec(2);
        let frames = dec.push(&RgbaImage::new(size_px, size_px, &cal_rgba)).to_vec();
        assert_eq!(frames, vec![cal_expected], "{tier:?} calibration");
        let frames = dec.push(&RgbaImage::new(size_px, size_px, &data_rgba)).to_vec();
        assert_eq!(frames, vec![data_expected.clone()], "{tier:?} data at FEC-2");

        // Wrong FEC level: the data frame must not decode (symbol size / RS geometry differ).
        let mut dec = GridDecoder::new(1u16 << tier as u8).expect("decoder");
        dec.set_fec(1);
        let _ = dec.push(&RgbaImage::new(size_px, size_px, &cal_rgba));
        let frames = dec.push(&RgbaImage::new(size_px, size_px, &data_rgba)).to_vec();
        assert!(
            !frames.contains(&data_expected),
            "{tier:?} must not decode at the wrong FEC level"
        );
    }
}
