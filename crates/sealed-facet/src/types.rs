//! Shared types of the grid decoder. Mirrors `packages/core/src/facet/types.ts` and `detect.ts` (LumaPlane).

/// An RGBA image, 4 bytes per pixel, row-major; `stride` bytes per row (≥ width × 4).
#[derive(Clone, Copy, Debug)]
pub struct RgbaImage<'a> {
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub data: &'a [u8],
}

impl<'a> RgbaImage<'a> {
    pub fn new(width: usize, height: usize, data: &'a [u8]) -> Self {
        Self {
            width,
            height,
            stride: width * 4,
            data,
        }
    }
    #[inline]
    pub fn px(&self, x: usize, y: usize) -> [u8; 4] {
        let o = y * self.stride + x * 4;
        [
            self.data[o],
            self.data[o + 1],
            self.data[o + 2],
            self.data[o + 3],
        ]
    }
}

/// Pixel layouts a camera may deliver (`facet_decoder_push_format`). The decoder works on RGBA.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum PixelFormat {
    Rgba8 = 0,
    /// iOS cameras (`kCVPixelFormatType_32BGRA`).
    Bgra8 = 1,
    /// 3 bytes per pixel, no alpha (some Android devices).
    Rgb8 = 2,
}

impl PixelFormat {
    pub fn from_u32(v: u32) -> Option<Self> {
        match v {
            0 => Some(Self::Rgba8),
            1 => Some(Self::Bgra8),
            2 => Some(Self::Rgb8),
            _ => None,
        }
    }
    pub fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgb8 => 3,
            _ => 4,
        }
    }
}

/// Repacks a frame of any supported layout into a tightly packed RGBA buffer. `data` must hold at least
/// `stride × height` bytes with `stride ≥ width × bpp`; returns false otherwise.
pub fn to_rgba(
    data: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    format: PixelFormat,
    out: &mut Vec<u8>,
) -> bool {
    let bpp = format.bytes_per_pixel();
    if width == 0 || height == 0 || stride < width * bpp || data.len() < stride * height {
        return false;
    }
    out.clear();
    out.reserve(width * height * 4);
    for y in 0..height {
        let row = &data[y * stride..y * stride + width * bpp];
        match format {
            PixelFormat::Rgba8 => out.extend_from_slice(row),
            PixelFormat::Bgra8 => {
                for p in row.chunks_exact(4) {
                    out.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
                }
            }
            PixelFormat::Rgb8 => {
                for p in row.chunks_exact(3) {
                    out.extend_from_slice(&[p[0], p[1], p[2], 255]);
                }
            }
        }
    }
    true
}

/// Linear-light luma (Rec. 709 weights over sRGB-decoded channels), 0..1.
#[derive(Clone, Debug)]
pub struct LumaPlane {
    pub width: usize,
    pub height: usize,
    pub data: Vec<f32>,
}

/// 3 × 3 row-major homography (grid units → image pixels), as in `homography.ts`.
pub type Homography = [f64; 9];

/// Grid tiers only; T0 (QR) is decoded by platform detectors.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum GridTier {
    T1 = 1,
    T2 = 2,
    T3 = 3,
    /// Mono palette mode (colour-only, 1 bit/cell, codec v4).
    T6 = 6,
    /// Quad palette mode (colour-only, 2 bits/cell, codec v4).
    T7 = 7,
    /// Octal palette mode (colour-only, 3 bits/cell, codec v4).
    T8 = 8,
}

impl GridTier {
    pub fn from_u8(t: u8) -> Option<Self> {
        match t {
            1 => Some(Self::T1),
            2 => Some(Self::T2),
            3 => Some(Self::T3),
            6 => Some(Self::T6),
            7 => Some(Self::T7),
            8 => Some(Self::T8),
            _ => None,
        }
    }
    pub fn is_palette(self) -> bool {
        matches!(self, Self::T6 | Self::T7 | Self::T8)
    }
    /// Slot in per-tier caches (0..6).
    pub fn slot(self) -> usize {
        match self {
            Self::T1 => 0,
            Self::T2 => 1,
            Self::T3 => 2,
            Self::T6 => 3,
            Self::T7 => 4,
            Self::T8 => 5,
        }
    }
}

/// Negotiated inner-FEC levels (codec v4): parity 32/48/64 per RS(255,k) codeword.
pub const FEC_PARITY: [usize; 3] = [32, 48, 64];
pub const FEC_RS_K: [usize; 3] = [223, 207, 191];
pub const DEFAULT_FEC_LEVEL: u8 = 1;
pub fn fec_rs_k(level: u8) -> usize {
    FEC_RS_K[(level.min(2)) as usize]
}
/// Symbol size of a grid tier at an FEC level: floor(codewords × rsK / 8) × 8.
pub fn symbol_size_for(tier: GridTier, fec_level: u8) -> usize {
    let spec = tier_spec(tier);
    (spec.codewords * fec_rs_k(fec_level) / 8) * 8
}
/// GMD erasure ladder for a parity: 0,8,… up to parity−8.
pub fn erasure_ladder(parity: usize) -> Vec<usize> {
    (0..=parity.saturating_sub(8)).step_by(8).collect()
}

/// Per-tier constants (`tiers.ts` TIERS) for the grid tiers. `grid` is the current (codec v2) grid size;
/// the v1 sizes live in `V1_GRID` (ADR-0025).
#[derive(Clone, Copy, Debug)]
pub struct TierSpec {
    pub tier: GridTier,
    pub grid: usize,
    pub bits_per_cell: u8,
    pub shape_bits: u8,
    pub colors: u8,
    pub symbol_size: usize,
    pub rs_n: usize,
    pub rs_k: usize,
    pub codewords: usize,
}

pub const TIERS: [TierSpec; 6] = [
    TierSpec {
        tier: GridTier::T1,
        grid: 120,
        bits_per_cell: 6,
        shape_bits: 4,
        colors: 4,
        symbol_size: 7240,
        rs_n: 255,
        rs_k: 207,
        codewords: 35,
    },
    TierSpec {
        tier: GridTier::T2,
        grid: 120,
        bits_per_cell: 7,
        shape_bits: 4,
        colors: 8,
        symbol_size: 8280,
        rs_n: 255,
        rs_k: 207,
        codewords: 40,
    },
    TierSpec {
        tier: GridTier::T3,
        grid: 152,
        bits_per_cell: 7,
        shape_bits: 4,
        colors: 8,
        symbol_size: 14072,
        rs_n: 255,
        rs_k: 207,
        codewords: 68,
    },
    TierSpec {
        tier: GridTier::T6,
        grid: 120,
        bits_per_cell: 1,
        shape_bits: 0,
        colors: 2,
        symbol_size: 1240,
        rs_n: 255,
        rs_k: 207,
        codewords: 6,
    },
    TierSpec {
        tier: GridTier::T7,
        grid: 152,
        bits_per_cell: 2,
        shape_bits: 0,
        colors: 4,
        symbol_size: 4344,
        rs_n: 255,
        rs_k: 207,
        codewords: 21,
    },
    TierSpec {
        tier: GridTier::T8,
        grid: 152,
        bits_per_cell: 3,
        shape_bits: 0,
        colors: 8,
        symbol_size: 6624,
        rs_n: 255,
        rs_k: 207,
        codewords: 32,
    },
];

/// Codec v1 grid sizes (ADR-0025): corner anchors only, no mid-edge lock anchors. A v2 receiver still decodes
/// v1 frames, so these sizes stay accepted alongside the v2 ones.
pub const V1_GRID: [usize; 3] = [112, 112, 144];

/// Codec version of a grid frame from its size, with the header version nibble as the authority (Phase 4):
/// v2 and v3 share the 120/152 sizes, so the size alone identifies v1 only. With a nibble, the two must agree
/// (v1 <-> 112/144, v2/v3 <-> 120/152); without one, the legacy size-only inference (120/152 -> 2). `None`
/// for other sizes or a nibble/size mismatch.
pub fn grid_version_for_size(n: usize, header_version: Option<u8>) -> Option<u8> {
    if let Some(v) = header_version {
        return match v {
            1 if V1_GRID.contains(&n) => Some(1),
            2 | 3 | 4 if TIERS.iter().any(|t| t.grid == n) => Some(v),
            _ => None,
        };
    }
    if V1_GRID.contains(&n) {
        Some(1)
    } else if TIERS.iter().any(|t| t.grid == n) {
        Some(2)
    } else {
        None
    }
}

/// Grid size of a tier under a codec version (1 = v1 layout, 2/3 = current sizes).
pub fn grid_for(tier: GridTier, version: u8) -> usize {
    if version == 1 && !tier.is_palette() {
        V1_GRID[tier as usize - 1]
    } else {
        tier_spec(tier).grid
    }
}

pub fn tier_spec(t: GridTier) -> &'static TierSpec {
    &TIERS[t.slot()]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FrameType {
    Calibration,
    Descriptor,
    Data,
    End,
}

/// Wall time per receive stage of the last processed frame, in milliseconds. A bucket is `None` when the
/// stage did not run in that frame, or cannot be timed on that path — never a guessed number. (On wasm32
/// there is no clock, so every bucket reads `None`.)
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ReceiveStageTimes {
    /// Anchor detection (detector scan + homography fit/refine).
    pub detect_ms: Option<f64>,
    /// Cell sampling + colour classification (plus the calibration fit on calibration frames).
    pub sample_ms: Option<f64>,
    /// Header + data Reed–Solomon decode.
    pub rs_decode_ms: Option<f64>,
    /// RaptorQ symbol ingest / block completion. Always `None` here: RaptorQ lives on the JavaScript side.
    pub raptor_q_ms: Option<f64>,
}

/// Phase 0 receive-path instrumentation (sealed-tauri transmission port): what the last processed frame
/// measured, so later phases compare decoders instead of guessing. A field is `None` when the metric is not
/// measurable in the path that produced the frame. Mirrors `ReceiveMetrics` in
/// `packages/core/src/facet/types.ts` (`track_source` is `trackSource`, and so on). `pixels_per_cell` and the
/// capture rate are not duplicated here: the former is `GridDecoder::pixels_per_cell`, the latter is measured
/// by the caller from push timestamps.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ReceiveMetrics {
    /// What the receiver is tracking: 0 = sealed anchor lock, 1 = AprilTag full-frame lock, 2 = AprilTag
    /// ROI lock, 5 = predicted holdover. `None` when the last frame achieved no lock. 3/4 are tauri-only.
    pub track_source: Option<u8>,
    /// RMS reprojection error (px) of the detected anchor centers through the fitted homography; `None` when
    /// no homography was fitted on the last frame.
    pub corner_error_px: Option<f64>,
    /// Candidate frames in the last push whose header/payload CRC failed after RS decode; `None` when no
    /// candidate was examined. Header strips that fail RS decode never become candidates and are not counted.
    pub crc_failed_tiles: Option<u32>,
    /// Cells suspected of glare in the last frame. `None`: the grid path has no saturation detector yet.
    pub glare_suspect_tiles: Option<u32>,
    /// Wall time per receive stage for the last processed frame; `None` before any frame is pushed.
    pub stage_times: Option<ReceiveStageTimes>,
    /// Consecutive image frames with zero usable grid cells (no observation sampled).
    pub zero_tile_streak: u32,
}
