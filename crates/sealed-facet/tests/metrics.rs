//! Phase 0 receive-path instrumentation (sealed-tauri transmission port): the metrics `GridDecoder`
//! reports per frame, and the `homography_corner_error` parity vector shared with the TypeScript test
//! (`packages/core/test/facet/receive-metrics.test.ts`).
use std::fs;
use std::path::PathBuf;

use sealed_facet::detect::{CornerSet, anchor_center_points, homography_corner_error};
use sealed_facet::homography::{homography_from_4, project};
use sealed_facet::layout::mid_center_points;
use sealed_facet::receiver::GridDecoder;
use sealed_facet::types::RgbaImage;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

/// Same fixed vector as the TypeScript test: an exact four-corner fit reads ~0, and one mid-edge anchor
/// displaced by 2 px reads sqrt(4 / 8) — the RMS over the eight fitted points.
#[test]
fn corner_error_matches_typescript_on_a_fixed_vector() {
    let n = 120usize;
    let centers = anchor_center_points(n);
    let dst: [[f64; 2]; 4] = [[100.0, 80.0], [520.0, 110.0], [500.0, 520.0], [90.0, 490.0]];
    let h = homography_from_4(&centers, &dst).expect("non-degenerate");
    let mids: [Option<[f64; 2]>; 4] = mid_center_points(n).map(|[x, y]| Some(project(&h, x, y)));
    let set = CornerSet {
        points: dst,
        unit: 3.5,
        score: 1.0,
        mids,
        version: 2,
        tag_code: 0,
        tag_corner_error_px: None,
    };
    let err = homography_corner_error(&set, n, &h, 2).expect("points");
    assert!(err < 1e-6, "exact fit: {err}");
    let mut perturbed = set.clone();
    perturbed.mids[0] = Some([
        perturbed.mids[0].unwrap()[0] + 2.0,
        perturbed.mids[0].unwrap()[1],
    ]);
    let err2 = homography_corner_error(&perturbed, n, &h, 2).expect("points");
    assert!(
        (err2 - 0.5f64.sqrt()).abs() < 1e-9,
        "one mid off by 2px over 8 points: {err2}"
    );
}

#[test]
fn fixture_frames_report_metrics_and_garbage_advances_the_streak() {
    let dir = fixtures_dir();
    let Ok(rd) = fs::read_dir(&dir) else {
        return;
    };
    let mut names: Vec<String> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".json") && n.starts_with("t1-"))
        .collect();
    names.sort();
    if names.is_empty() {
        return;
    }
    let mut dec = GridDecoder::new(1 << 1).expect("decoder");
    let mut decoded_any = false;
    for name in &names {
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join(name)).unwrap()).unwrap();
        let cap = &json["capture"];
        let (w, h) = (
            cap["width"].as_u64().unwrap() as usize,
            cap["height"].as_u64().unwrap() as usize,
        );
        let rgba = fs::read(dir.join(cap["file"].as_str().unwrap())).unwrap();
        let img = RgbaImage::new(w, h, &rgba);
        let frames = dec.push(&img);
        if !frames.is_empty() {
            decoded_any = true;
            let m = dec.last_metrics();
            assert_eq!(m.track_source, Some(0), "{name}: anchor lock");
            assert!(
                m.corner_error_px.is_some_and(|e| e.is_finite() && e >= 0.0),
                "{name}: corner error"
            );
            assert_eq!(m.crc_failed_tiles, Some(0), "{name}: no CRC failures");
            assert_eq!(m.glare_suspect_tiles, None, "{name}: glare unmeasured");
            assert_eq!(m.zero_tile_streak, 0, "{name}: usable tiles");
            assert_eq!(m.stage_times, None, "{name}: plain push() does not time stages");
        }
    }
    assert!(decoded_any, "fixtures should decode at least one frame");

    // A uniform frame has no anchors: nothing usable, so the streak advances and the lock fields clear.
    let blank = vec![128u8; 64 * 64 * 4];
    let img = RgbaImage::new(64, 64, &blank);
    dec.push(&img);
    let m = dec.last_metrics();
    assert_eq!(m.zero_tile_streak, 1);
    assert_eq!(m.track_source, None);
    assert_eq!(m.corner_error_px, None);
    assert_eq!(m.crc_failed_tiles, None);
    dec.push(&img);
    assert_eq!(dec.last_metrics().zero_tile_streak, 2);

    // push_timed measures stages (native clock): detect ran, the rest did not, RaptorQ never does here.
    let (frames, _) = dec.push_timed(&img);
    assert!(frames.is_empty());
    let m = dec.last_metrics();
    let st = m.stage_times.expect("push_timed measures stages");
    assert!(st.detect_ms.is_some());
    assert!(st.sample_ms.is_none());
    assert!(st.rs_decode_ms.is_none());
    assert!(st.raptor_q_ms.is_none());
}
