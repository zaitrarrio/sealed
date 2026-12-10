//! Phase 2 dual-code: two T1 frames of one stream, side by side in a single push, must both decode —
//! same stream id, disjoint (SBN, ESI) — and one code alone must not invent a neighbour (mirrors tauri
//! `session.rs::two_codes_decode_side_by_side_and_stacked` / `one_code_does_not_invent_a_neighbour`).
//!
//! Fixtures are made by `pnpm fixtures:dual` in `packages/core` (git-ignored); skipped when absent.
use std::fs;
use std::path::PathBuf;

use base64::Engine;
use sealed_facet::receiver::GridDecoder;
use sealed_facet::types::RgbaImage;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

fn b64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .expect("base64")
}

fn load(name: &str) -> Option<(usize, usize, Vec<u8>, serde_json::Value)> {
    let dir = fixtures_dir();
    let text = fs::read_to_string(dir.join(format!("{name}.json"))).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let cap = &json["capture"];
    let (w, h) = (
        cap["width"].as_u64()? as usize,
        cap["height"].as_u64()? as usize,
    );
    let rgba = fs::read(dir.join(cap["file"].as_str()?)).ok()?;
    Some((w, h, rgba, json))
}

#[test]
fn two_t1_codes_decode_in_one_push() {
    let Some((w, h, rgba, _cal_json)) = load("dual-t1-cal") else {
        eprintln!("skipping: dual-t1-cal fixture missing (run `pnpm fixtures:dual` in packages/core)");
        return;
    };
    let Some((dw, dh, drgba, data_json)) = load("dual-t1-data") else {
        eprintln!("skipping: dual-t1-data fixture missing (run `pnpm fixtures:dual` in packages/core)");
        return;
    };
    let mut dec = GridDecoder::new(1 << 1).expect("decoder");

    // Calibration pair first, as on a device: both copies calibrate the same stream/tier.
    let img = RgbaImage::new(w, h, &rgba);
    let cal_frames = dec.push(&img).to_vec();
    assert!(
        !cal_frames.is_empty(),
        "calibration pair decoded no frames"
    );

    // One push of the data pair must yield both frames.
    let img = RgbaImage::new(dw, dh, &drgba);
    let frames = dec.push(&img).to_vec();
    let truth = &data_json["truth"];
    let headers: Vec<Vec<u8>> = truth["headers"]
        .as_array()
        .expect("truth.headers")
        .iter()
        .map(|v| b64(v.as_str().unwrap()))
        .collect();
    assert_eq!(headers.len(), 2);
    assert_ne!(headers[0], headers[1], "the two codes must carry different frames");
    assert_eq!(
        frames.len(),
        2,
        "expected both codes in one push, got {}",
        frames.len()
    );
    // Same stream, disjoint symbols: headers are 12 bytes (stream id at [2..6], sbn [6], esi [7..10] — see
    // `header.rs`); compare the full headers against truth in left/right order.
    let got_headers: Vec<Vec<u8>> = frames.iter().map(|f| f[..12].to_vec()).collect();
    assert_eq!(got_headers, headers, "decoded headers must match the pair in order");
    assert_eq!(frames[0][2..6], frames[1][2..6], "both codes must share the stream id");
    assert_eq!(
        &frames[0][2..6],
        &b64(truth["streamId"].as_str().unwrap())[..],
        "stream id must match the fixture"
    );
    // Both codes read at the same resolution: two pixels-per-cell entries, one per set.
    assert_eq!(
        dec.pixels_per_cell_list().len(),
        2,
        "expected a pixels-per-cell entry per decoded code"
    );
}

#[test]
fn one_t1_code_does_not_invent_a_neighbour() {
    let Some((w, h, rgba, _)) = load("dual-t1-cal") else {
        eprintln!("skipping: dual-t1-cal fixture missing (run `pnpm fixtures:dual` in packages/core)");
        return;
    };
    // The left code alone: crop the composed canvas to the first 500×500 square.
    assert!(w >= 1000 && h == 500, "fixture canvas must be 1008x500, got {w}x{h}");
    let mut single = Vec::with_capacity(500 * 500 * 4);
    for y in 0..500 {
        let s = (y * w) * 4;
        single.extend_from_slice(&rgba[s..s + 500 * 4]);
    }
    let mut dec = GridDecoder::new(1 << 1).expect("decoder");
    let img = RgbaImage::new(500, 500, &single);
    let frames = dec.push(&img).to_vec();
    assert!(
        frames.len() <= 1,
        "one code must not invent a neighbour: got {} frames",
        frames.len()
    );
}
