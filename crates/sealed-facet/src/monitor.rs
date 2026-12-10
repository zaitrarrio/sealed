//! Monitor telemetry record (Phase 3b).
//!
//! Plain-Rust mirror of `MonitorTelemetry` / `MonitorTimingSummary` in
//! `packages/core/src/facet/monitor.ts` — the same JSON shape, so the native decoder path can report
//! telemetry the TypeScript `MonitorSession` (and the Benchmark screen's monitor card) understands
//! without any translation layer. Field names are camelCase in the JSON to match the TypeScript
//! record exactly; see the `json_field_names_match_typescript` test, which pins that parity.
//!
//! Deliberately dependency-free: this crate ships as a cdylib/staticlib with an empty
//! `[dependencies]` table, and serde lives only in `[dev-dependencies]`, so the record serializes
//! with a small hand-written writer (`to_json`) instead of a derive. Strict validation (ranges,
//! enums, unknown keys) lives in TypeScript's `parseMonitorMessage`, which is the gate every
//! inbound monitor message passes through. The native path fills this in from its own counters
//! (frames in, frames decoded, symbols, decode time); the `BenchmarkMeter` in TypeScript is the
//! reference producer today.

/// Which side of a transfer the telemetry comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorRole {
    Sender,
    Receiver,
}

impl MonitorRole {
    pub fn as_str(self) -> &'static str {
        match self {
            MonitorRole::Sender => "sender",
            MonitorRole::Receiver => "receiver",
        }
    }
}

/// Where the BenchmarkMeter run got to; the first stage that did not happen is where to look.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorStage {
    NoInput,
    NoSealedFrames,
    Receiving,
    Complete,
    Verified,
    Failed,
}

impl MonitorStage {
    pub fn as_str(self) -> &'static str {
        match self {
            MonitorStage::NoInput => "no-input",
            MonitorStage::NoSealedFrames => "no-sealed-frames",
            MonitorStage::Receiving => "receiving",
            MonitorStage::Complete => "complete",
            MonitorStage::Verified => "verified",
            MonitorStage::Failed => "failed",
        }
    }
}

/// Decoder path in use: QR (platform detector), colour grid, monochrome patch, or learned modem.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorMode {
    Qr,
    Grid,
    Patch,
    Learned,
}

impl MonitorMode {
    pub fn as_str(self) -> &'static str {
        match self {
            MonitorMode::Qr => "qr",
            MonitorMode::Grid => "grid",
            MonitorMode::Patch => "patch",
            MonitorMode::Learned => "learned",
        }
    }
}

/// Which decoder handled camera frames: the native module or the JavaScript one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorDecoder {
    Native,
    Javascript,
}

impl MonitorDecoder {
    pub fn as_str(self) -> &'static str {
        match self {
            MonitorDecoder::Native => "native",
            MonitorDecoder::Javascript => "javascript",
        }
    }
}

/// The T0 QR stream setting in force on the sending device (tiers.ts `QrStreamSetting`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonitorQrProfile {
    pub symbol_size: u32,
    pub codes_per_screen: u8,
    pub hold_refreshes60: u32,
}

/// The settings in force on the sending device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonitorProfile {
    /// Tier 0–5, or None before the descriptor lands.
    pub tier: Option<u8>,
    /// T0 QR setting, or None when the stream is not QR.
    pub qr: Option<MonitorQrProfile>,
}

/// The telemetry record (versioned, `v: 1`). Tauri's tiles/cells map onto sealed's symbols/frames:
/// `frames_ok` is valid Sealed frames, `symbols_ok` / `symbols_needed` the RaptorQ progress,
/// `coverage` the received fraction.
#[derive(Clone, Debug, PartialEq)]
pub struct MonitorTelemetry {
    pub v: u32,
    pub role: MonitorRole,
    /// Epoch ms on the sending device.
    pub ts: u64,
    /// The stream is locked: descriptor known and frames flowing.
    pub locked: bool,
    pub stage: MonitorStage,
    /// Tier 0–5, or None before the descriptor lands.
    pub tier: Option<u8>,
    pub mode: MonitorMode,
    pub decoder: Option<MonitorDecoder>,
    /// Valid Sealed frames decoded this session.
    pub frames_ok: u64,
    /// Capture inputs (camera frames / detector reads).
    pub frames_total: u64,
    pub symbols_ok: u64,
    pub symbols_needed: u64,
    /// Received fraction 0–1.
    pub coverage: f64,
    pub goodput_bps: u64,
    /// Capture inputs per second.
    pub fps: f64,
    /// Decode ms per camera frame; None on the platform-detector (QR) path.
    pub decode_ms: Option<f64>,
    /// Recent error strings, most recent last, max 3.
    pub errors: Vec<String>,
    /// The settings in force on the sending device.
    pub profile: MonitorProfile,
    /// One-line human note, e.g. the receiver's current hint.
    pub note: Option<String>,
}

/// The timing-report payload: the Benchmark/Timing summary for the current session.
#[derive(Clone, Debug, PartialEq)]
pub struct MonitorTimingSummary {
    pub v: u32,
    pub stage: MonitorStage,
    pub tier: Option<u8>,
    pub mode: MonitorMode,
    pub decoder: Option<MonitorDecoder>,
    pub elapsed_ms: u64,
    pub time_to_first_frame_ms: Option<u64>,
    pub inputs: u64,
    pub valid_frames: u64,
    pub fraction: f64,
    pub goodput_bps: u64,
    pub decode_ms: Option<f64>,
    pub verified: Option<bool>,
    pub error: Option<String>,
}

/// Minimal JSON string escaping for the record's free-text fields (`errors`, `note`).
fn json_escape(out: &mut String, s: &str) {
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
}

fn opt_u8(v: Option<u8>) -> String {
    match v {
        Some(n) => n.to_string(),
        None => "null".to_string(),
    }
}

fn opt_f64(v: Option<f64>) -> String {
    match v {
        Some(n) => format!("{n:?}"),
        None => "null".to_string(),
    }
}

fn fmt_f64(v: f64) -> String {
    // Debug formatting keeps whole numbers whole (20 rather than 20.0) and round-trips exactly.
    format!("{v:?}")
}

impl MonitorTelemetry {
    /// The exact JSON the TypeScript `MonitorTelemetry` parses (field names camelCase).
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        out.push_str("{\"v\":");
        out.push_str(&self.v.to_string());
        out.push_str(",\"role\":\"");
        out.push_str(self.role.as_str());
        out.push_str("\",\"ts\":");
        out.push_str(&self.ts.to_string());
        out.push_str(",\"locked\":");
        out.push_str(if self.locked { "true" } else { "false" });
        out.push_str(",\"stage\":\"");
        out.push_str(self.stage.as_str());
        out.push_str("\",\"tier\":");
        out.push_str(&opt_u8(self.tier));
        out.push_str(",\"mode\":\"");
        out.push_str(self.mode.as_str());
        out.push_str("\",\"decoder\":");
        match self.decoder {
            Some(d) => {
                out.push('"');
                out.push_str(d.as_str());
                out.push('"');
            }
            None => out.push_str("null"),
        }
        out.push_str(",\"framesOk\":");
        out.push_str(&self.frames_ok.to_string());
        out.push_str(",\"framesTotal\":");
        out.push_str(&self.frames_total.to_string());
        out.push_str(",\"symbolsOk\":");
        out.push_str(&self.symbols_ok.to_string());
        out.push_str(",\"symbolsNeeded\":");
        out.push_str(&self.symbols_needed.to_string());
        out.push_str(",\"coverage\":");
        out.push_str(&fmt_f64(self.coverage));
        out.push_str(",\"goodputBps\":");
        out.push_str(&self.goodput_bps.to_string());
        out.push_str(",\"fps\":");
        out.push_str(&fmt_f64(self.fps));
        out.push_str(",\"decodeMs\":");
        out.push_str(&opt_f64(self.decode_ms));
        out.push_str(",\"errors\":[");
        for (i, e) in self.errors.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            json_escape(&mut out, e);
            out.push('"');
        }
        out.push_str("],\"profile\":{\"tier\":");
        out.push_str(&opt_u8(self.profile.tier));
        out.push_str(",\"qr\":");
        match self.profile.qr {
            Some(q) => {
                out.push_str("{\"symbolSize\":");
                out.push_str(&q.symbol_size.to_string());
                out.push_str(",\"codesPerScreen\":");
                out.push_str(&q.codes_per_screen.to_string());
                out.push_str(",\"holdRefreshes60\":");
                out.push_str(&q.hold_refreshes60.to_string());
                out.push('}');
            }
            None => out.push_str("null"),
        }
        out.push('}');
        if let Some(note) = &self.note {
            out.push_str(",\"note\":\"");
            json_escape(&mut out, note);
            out.push('"');
        }
        out.push('}');
        out
    }
}

impl MonitorTimingSummary {
    /// The exact JSON the TypeScript `MonitorTimingSummary` parses.
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        out.push_str("{\"v\":");
        out.push_str(&self.v.to_string());
        out.push_str(",\"stage\":\"");
        out.push_str(self.stage.as_str());
        out.push_str("\",\"tier\":");
        out.push_str(&opt_u8(self.tier));
        out.push_str(",\"mode\":\"");
        out.push_str(self.mode.as_str());
        out.push_str("\",\"decoder\":");
        match self.decoder {
            Some(d) => {
                out.push('"');
                out.push_str(d.as_str());
                out.push('"');
            }
            None => out.push_str("null"),
        }
        out.push_str(",\"elapsedMs\":");
        out.push_str(&self.elapsed_ms.to_string());
        out.push_str(",\"timeToFirstFrameMs\":");
        match self.time_to_first_frame_ms {
            Some(n) => out.push_str(&n.to_string()),
            None => out.push_str("null"),
        }
        out.push_str(",\"inputs\":");
        out.push_str(&self.inputs.to_string());
        out.push_str(",\"validFrames\":");
        out.push_str(&self.valid_frames.to_string());
        out.push_str(",\"fraction\":");
        out.push_str(&fmt_f64(self.fraction));
        out.push_str(",\"goodputBps\":");
        out.push_str(&self.goodput_bps.to_string());
        out.push_str(",\"decodeMs\":");
        out.push_str(&opt_f64(self.decode_ms));
        out.push_str(",\"verified\":");
        match self.verified {
            Some(true) => out.push_str("true"),
            Some(false) => out.push_str("false"),
            None => out.push_str("null"),
        }
        out.push_str(",\"error\":");
        match &self.error {
            Some(e) => {
                out.push('"');
                json_escape(&mut out, e);
                out.push('"');
            }
            None => out.push_str("null"),
        }
        out.push('}');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn sample_telemetry() -> MonitorTelemetry {
        MonitorTelemetry {
            v: 1,
            role: MonitorRole::Receiver,
            ts: 1_700_000_000_000,
            locked: true,
            stage: MonitorStage::Receiving,
            tier: Some(2),
            mode: MonitorMode::Grid,
            decoder: Some(MonitorDecoder::Native),
            frames_ok: 12,
            frames_total: 40,
            symbols_ok: 30,
            symbols_needed: 100,
            coverage: 0.3,
            goodput_bps: 2048,
            fps: 20.0,
            decode_ms: Some(9.0),
            errors: vec![],
            profile: MonitorProfile { tier: Some(2), qr: None },
            note: None,
        }
    }

    #[test]
    fn json_field_names_match_typescript() {
        // The TypeScript record's exact field names (packages/core/src/facet/monitor.ts).
        let v: Value = serde_json::from_str(&sample_telemetry().to_json()).unwrap();
        let obj = v.as_object().unwrap();
        for key in [
            "v", "role", "ts", "locked", "stage", "tier", "mode", "decoder", "framesOk",
            "framesTotal", "symbolsOk", "symbolsNeeded", "coverage", "goodputBps", "fps",
            "decodeMs", "errors", "profile",
        ] {
            assert!(obj.contains_key(key), "missing field {key}");
        }
        assert_eq!(obj["role"], json!("receiver"));
        assert_eq!(obj["stage"], json!("receiving"));
        assert_eq!(obj["mode"], json!("grid"));
        assert_eq!(obj["decoder"], json!("native"));
        assert_eq!(obj["framesOk"], json!(12));
        assert_eq!(obj["coverage"], json!(0.3));
        // `note` is omitted when absent, never null.
        assert!(!obj.contains_key("note"));
        let profile = obj["profile"].as_object().unwrap();
        assert_eq!(profile["tier"], json!(2));
        assert_eq!(profile["qr"], Value::Null);
    }

    #[test]
    fn json_escapes_free_text_and_keeps_qr_profile() {
        let mut t = sample_telemetry();
        t.profile.qr = Some(MonitorQrProfile { symbol_size: 840, codes_per_screen: 1, hold_refreshes60: 6 });
        t.errors = vec!["bad \"quote\" \\ slash\nnewline".to_string()];
        t.note = Some("tilt the phone".to_string());
        let v: Value = serde_json::from_str(&t.to_json()).unwrap();
        assert_eq!(v["errors"][0], json!("bad \"quote\" \\ slash\nnewline"));
        assert_eq!(v["note"], json!("tilt the phone"));
        assert_eq!(v["profile"]["qr"]["symbolSize"], json!(840));
        assert_eq!(v["profile"]["qr"]["codesPerScreen"], json!(1));
        assert_eq!(v["profile"]["qr"]["holdRefreshes60"], json!(6));
    }

    #[test]
    fn timing_summary_json_names_stages_and_fields() {
        let s = MonitorTimingSummary {
            v: 1,
            stage: MonitorStage::Verified,
            tier: Some(3),
            mode: MonitorMode::Grid,
            decoder: Some(MonitorDecoder::Javascript),
            elapsed_ms: 4000,
            time_to_first_frame_ms: Some(800),
            inputs: 80,
            valid_frames: 24,
            fraction: 0.3,
            goodput_bps: 2048,
            decode_ms: Some(9.0),
            verified: Some(true),
            error: None,
        };
        let v: Value = serde_json::from_str(&s.to_json()).unwrap();
        assert_eq!(v["stage"], json!("verified"));
        assert_eq!(v["timeToFirstFrameMs"], json!(800));
        assert_eq!(v["decoder"], json!("javascript"));
        assert_eq!(v["verified"], json!(true));
        assert_eq!(v["error"], Value::Null);
        // Every stage serializes to its TypeScript string.
        for (stage, want) in [
            (MonitorStage::NoInput, "no-input"),
            (MonitorStage::NoSealedFrames, "no-sealed-frames"),
            (MonitorStage::Receiving, "receiving"),
            (MonitorStage::Complete, "complete"),
            (MonitorStage::Verified, "verified"),
            (MonitorStage::Failed, "failed"),
        ] {
            let v: Value = serde_json::from_str(&MonitorTimingSummary { stage, ..s.clone() }.to_json()).unwrap();
            assert_eq!(v["stage"], json!(want));
        }
    }
}
