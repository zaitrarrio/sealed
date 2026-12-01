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
}

impl GridTier {
    pub fn from_u8(t: u8) -> Option<Self> {
        match t {
            1 => Some(Self::T1),
            2 => Some(Self::T2),
            3 => Some(Self::T3),
            _ => None,
        }
    }
}

/// Per-tier constants (`tiers.ts` TIERS) for the grid tiers. `grid` is the current (codec v2) grid size;
/// the v1 sizes live in `V1_GRID` (ADR-0025).
#[derive(Clone, Copy, Debug)]
pub struct TierSpec {
    pub tier: GridTier,
    pub grid: usize,
    pub bits_per_cell: u8,
    pub colors: u8,
    pub symbol_size: usize,
    pub rs_n: usize,
    pub rs_k: usize,
    pub codewords: usize,
}

pub const TIERS: [TierSpec; 3] = [
    TierSpec {
        tier: GridTier::T1,
        grid: 120,
        bits_per_cell: 6,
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
        colors: 8,
        symbol_size: 14072,
        rs_n: 255,
        rs_k: 207,
        codewords: 68,
    },
];

/// Codec v1 grid sizes (ADR-0025): corner anchors only, no mid-edge lock anchors. A v2 receiver still decodes
/// v1 frames, so these sizes stay accepted alongside the v2 ones.
pub const V1_GRID: [usize; 3] = [112, 112, 144];

/// Codec version of a grid frame from its size alone (v1: 112/144; v2: 120/152). `None` for other sizes.
pub fn grid_version_for_size(n: usize) -> Option<u8> {
    if V1_GRID.contains(&n) {
        Some(1)
    } else if TIERS.iter().any(|t| t.grid == n) {
        Some(2)
    } else {
        None
    }
}

/// Grid size of a tier under a codec version (1 = v1 layout, 2 = current).
pub fn grid_for(tier: GridTier, version: u8) -> usize {
    if version == 1 {
        V1_GRID[tier as usize - 1]
    } else {
        tier_spec(tier).grid
    }
}

pub fn tier_spec(t: GridTier) -> &'static TierSpec {
    &TIERS[t as usize - 1]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FrameType {
    Calibration,
    Descriptor,
    Data,
    End,
}
