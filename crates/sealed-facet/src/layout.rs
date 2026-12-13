//! Facet grid geometry (spec §7.2) and the mapping between frame payload bytes and cells (spec §7.4, §7.5).
//! Port of `packages/core/src/facet/layout.ts`.
//!
//! Coordinates: cell (x, y) covers [x, x+1] × [y, y+1] in grid units; the grid spans [0, N]² and is surrounded by
//! a quiet zone of `QUIET_CELLS` background cells.
//!
//! Anchors (8 × 8 cells at each corner) are concentric square bands one cell wide. Band d (Chebyshev distance d
//! from the anchor's outer edge, d = 0..3; band 3 is the central 2 × 2) is light or dark per `ANCHOR_BANDS`. The
//! outer two bands are always light, dark; the inner two identify the corner by the run pattern *between* the two
//! band-0 squares: TL D1 L4 D1, TR D1 L1 D2 L1 D1, BR D2 L2 D2, BL D6. TL has a 4 × 4 light center that receivers
//! use as their white reference.

use std::sync::OnceLock;

use crate::apriltag::tag_dark;
use crate::header::{APRILTAG_CODEC_VERSION, CODEC_VERSION, QUAD_FEC_CODEC_VERSION};
use crate::palette::GRAY_RAMP;
use crate::random::{SeedPart, Xorshift32, seed_from, shuffle_in_place};
use crate::types::{DEFAULT_FEC_LEVEL, GridTier, TIERS, fec_rs_k, grid_for, symbol_size_for, tier_spec};

pub const QUIET_CELLS: usize = 2;
pub const ANCHOR_CELLS: usize = 8;

/// Corner index: 0 TL, 1 TR, 2 BR, 3 BL.
pub type Corner = usize;
pub const CORNER_NAMES: [&str; 4] = ["TL", "TR", "BR", "BL"];

/// Light (1) / dark (0) for bands 0 (outer) … 3 (center 2 × 2), per corner.
pub const ANCHOR_BANDS: [[u8; 4]; 4] = [
    [1, 0, 1, 1], // TL
    [1, 0, 1, 0], // TR
    [1, 0, 0, 1], // BR
    [1, 0, 0, 0], // BL
];

/// Run lengths (in cells) of the 6-cell interior between the two band-0 squares along a line through the center.
/// The interior always starts and ends dark and alternates dark/light. Corners > 3 are taken modulo 4.
pub fn anchor_interior_runs(corner: Corner) -> Vec<u32> {
    let b = ANCHOR_BANDS[corner % 4];
    let seq = [b[1], b[2], b[3], b[3], b[2], b[1]];
    let mut runs: Vec<u32> = Vec::new();
    let mut prev: Option<u8> = None;
    for v in seq {
        if prev == Some(v) {
            if let Some(last) = runs.last_mut() {
                *last += 1;
            }
        } else {
            runs.push(1);
        }
        prev = Some(v);
    }
    runs
}

/// Interior run templates indexed by corner (what `anchor_interior_runs` yields for each corner).
pub const ANCHOR_INTERIOR_RUNS: [&[u32]; 4] = [&[1, 4, 1], &[1, 1, 2, 1, 1], &[2, 2, 2], &[6]];

/// Which sides of each anchor face the quiet zone: [x side (-1 or +1), y side (-1 or +1)].
pub const ANCHOR_QUIET_SIDES: [[i8; 2]; 4] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

/// Codec v2 mid-edge anchors (ADR-0025): 6 × 6 cells, one per edge midpoint.
pub const MID_CELLS: usize = 6;
/// Light (1) / dark (0) for bands 0 (outer) … 2 (center 2 × 2) of a mid-edge anchor.
pub const MID_BANDS: [u8; 3] = [1, 0, 1];
/// Interior run lengths (cells) along a line through a mid-edge anchor's center: D1 L2 D1.
pub const MID_INTERIOR_RUNS: [u32; 3] = [1, 2, 1];
/// Mid-edge anchor identity in the detector: corners are 0–3, a mid is 4.
pub const MID_ID: usize = 4;

/// Mid-edge anchor origins (top, right, bottom, left) for an N-cell grid, as [x0, y0] cell origins.
pub fn mid_anchor_origins(n: usize) -> [[usize; 2]; 4] {
    let h = n / 2 - MID_CELLS / 2;
    [
        [h, 2],
        [n - 2 - MID_CELLS, h],
        [h, n - 2 - MID_CELLS],
        [2, h],
    ]
}

/// Mid-edge anchor centers in grid units, by edge (top, right, bottom, left).
pub fn mid_center_points(n: usize) -> [[f64; 2]; 4] {
    let h = n as f64 / 2.0;
    let nf = n as f64;
    [[h, 5.0], [nf - 5.0, h], [h, nf - 5.0], [5.0, h]]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CellKind {
    Data = 0,
    Anchor = 1,
    HeaderTop = 2,
    HeaderBottom = 3,
}

#[derive(Clone, Debug)]
pub struct GridLayout {
    pub tier: GridTier,
    /// Codec version of this layout (1 = corner anchors only; 2 = + mid-edge lock anchors; 3 = v2 layout
    /// with tag36h11 corner tags, Phase 4; 4 = v2 geometry, palette/FEC). Size alone identifies v1
    /// only — v2/v3/v4 share 120/152, so the header version nibble is the authority.
    pub version: u8,
    pub fec_level: u8,
    pub colors: u8,
    pub shape_bits: u8,
    pub rs_k: usize,
    /// AprilTag code painted in the corner zones (v3 only; 0 = A, 1 = B).
    pub tag_code: u8,
    /// Tag IDs painted in the corners (v3 only; 0 otherwise), in TL, TR, BR, BL order.
    pub tag_ids: [u32; 4],
    pub n: usize,
    /// `CellKind` (as u8) per cell, index y * n + x.
    pub kind: Vec<u8>,
    /// Anchor cells: 1 light, 0 dark (0 for non-anchor cells).
    pub anchor_light: Vec<u8>,
    /// Header strip cells in bit order (row-major within the strip).
    pub header_top: Vec<u32>,
    pub header_bottom: Vec<u32>,
    /// Data cells in the tier's fixed pseudo-random permutation order.
    pub data_order: Vec<u32>,
    /// Anchor centers in grid units, by corner.
    pub anchor_centers: [[f64; 2]; 4],
    /// Mid-edge anchor centers in grid units, by edge (top, right, bottom, left); empty for v1.
    pub mid_centers: Vec<[f64; 2]>,
    pub bits_per_cell: u8,
    pub codewords: usize,
    /// Cells that carry codeword bits (the rest of `data_order` is padding).
    pub cells_used: usize,
    /// Bytes in the interleaved codeword stream (codewords × 255).
    pub stream_bytes: usize,
    /// Systematic bytes (codewords × 207); the payload occupies the first T of them.
    pub systematic_bytes: usize,
    pub symbol_size: usize,
}

fn build_layout(tier: GridTier, version: u8, tag_code: u8, fec_level: u8) -> GridLayout {
    let spec = tier_spec(tier);
    let n = grid_for(tier, version);
    let mut kind = vec![CellKind::Data as u8; n * n];
    let mut anchor_light = vec![0u8; n * n];
    let origins = [
        [0, 0],
        [n - ANCHOR_CELLS, 0],
        [n - ANCHOR_CELLS, n - ANCHOR_CELLS],
        [0, n - ANCHOR_CELLS],
    ];
    // v3 paints the four 8x8 corner zones as tag36h11 tags (code A/B per `tag_code`); v1/v2 paint the
    // concentric-band anchors. The tag border ring is dark and the data bits follow the codeword, so the
    // v3 corner reads as `anchor_light` exactly like a band anchor does downstream.
    let mut tag_ids = [0u32; 4];
    for (corner, [ox, oy]) in origins.into_iter().enumerate() {
        if version == APRILTAG_CODEC_VERSION {
            let id = crate::apriltag::tag_id_for(tag_code, corner).unwrap_or(0);
            tag_ids[corner] = id;
            for ay in 0..ANCHOR_CELLS {
                for ax in 0..ANCHOR_CELLS {
                    let idx = (oy + ay) * n + ox + ax;
                    kind[idx] = CellKind::Anchor as u8;
                    anchor_light[idx] = u8::from(!tag_dark(id, ay, ax));
                }
            }
            continue;
        }
        let bands = ANCHOR_BANDS[corner];
        for ay in 0..ANCHOR_CELLS {
            for ax in 0..ANCHOR_CELLS {
                let d = ax
                    .min(ANCHOR_CELLS - 1 - ax)
                    .min(ay)
                    .min(ANCHOR_CELLS - 1 - ay);
                let idx = (oy + ay) * n + ox + ax;
                kind[idx] = CellKind::Anchor as u8;
                anchor_light[idx] = bands[d];
            }
        }
    }
    // Codec v2+: a 6 × 6 mid-edge anchor on each edge midpoint (ADR-0025). The mid anchors are Anchor-kind
    // cells, so rendering, the known-structure model and calibration pick them up from `anchor_light` with no
    // further changes. v3 keeps the mids.
    if version >= 2 {
        for [ox, oy] in mid_anchor_origins(n) {
            for ay in 0..MID_CELLS {
                for ax in 0..MID_CELLS {
                    let d = ax.min(MID_CELLS - 1 - ax).min(ay).min(MID_CELLS - 1 - ay);
                    let idx = (oy + ay) * n + ox + ax;
                    assert!(
                        kind[idx] == CellKind::Data as u8,
                        "tier {tier:?}: mid-edge anchor overlaps a reserved cell"
                    );
                    kind[idx] = CellKind::Anchor as u8;
                    anchor_light[idx] = MID_BANDS[d];
                }
            }
        }
    }
    let mut top: Vec<u32> = Vec::new();
    let mut bottom: Vec<u32> = Vec::new();
    for r in 0..2 {
        for x in 9..=n - 10 {
            let t = r * n + x;
            let b = (n - 2 + r) * n + x;
            kind[t] = CellKind::HeaderTop as u8;
            kind[b] = CellKind::HeaderBottom as u8;
            top.push(t as u32);
            bottom.push(b as u32);
        }
    }
    let mut data_order: Vec<u32> = (0..n * n)
        .filter(|&i| kind[i] == CellKind::Data as u8)
        .map(|i| i as u32)
        .collect();
    let mut rng = Xorshift32::new(seed_from(&[
        SeedPart::Bytes(b"facet/v1/cells"),
        SeedPart::U32(tier as u32),
    ]));
    shuffle_in_place(&mut data_order, &mut rng);

    let bpc = spec.bits_per_cell;
    let stream_bytes = spec.codewords * spec.rs_n;
    let cells_used = (stream_bytes * 8).div_ceil(bpc as usize);
    debug_assert!(
        cells_used <= data_order.len(),
        "tier {tier:?}: {cells_used} cells needed"
    );
    let rs_k = fec_rs_k(fec_level);
    let symbol_size = symbol_size_for(tier, fec_level);
    debug_assert!(
        spec.codewords * rs_k >= symbol_size,
        "tier {tier:?}: symbol does not fit"
    );
    let half = ANCHOR_CELLS as f64 / 2.0;
    let nf = n as f64;
    GridLayout {
        tier,
        version,
        fec_level,
        colors: spec.colors,
        shape_bits: spec.shape_bits,
        rs_k,
        tag_code,
        tag_ids,
        n,
        kind,
        anchor_light,
        header_top: top,
        header_bottom: bottom,
        data_order,
        anchor_centers: [
            [half, half],
            [nf - half, half],
            [nf - half, nf - half],
            [half, nf - half],
        ],
        mid_centers: if version >= 2 {
            mid_center_points(n).to_vec()
        } else {
            Vec::new()
        },
        bits_per_cell: bpc,
        codewords: spec.codewords,
        cells_used,
        stream_bytes,
        systematic_bytes: spec.codewords * rs_k,
        symbol_size,
    }
}

/// Slot of a (version, tag_code, fec_level) layout: 0 = v1, 1 = v2, 2 = v3 code A, 3 = v3 code B,
/// 4..7 = v4 at FEC-0/1/2.
fn layout_slot(version: u8, tag_code: u8, fec_level: u8) -> usize {
    match version {
        1 => 0,
        2 => 1,
        3 => 2 + (tag_code as usize & 1),
        4 => 4 + (fec_level.min(2) as usize),
        _ => panic!("unknown codec version {version}"),
    }
}

const LAYOUT_SLOTS: usize = 7;
const GRID_TIER_SLOTS: usize = 6;

/// The fixed layout of a grid tier, codec version, tag code and FEC level, built once per combination.
/// Palette tiers exist only under v4; v1–v3 layouts are always FEC-1.
pub fn grid_layout_fec(
    tier: GridTier,
    version: u8,
    tag_code: u8,
    fec_level: u8,
) -> &'static GridLayout {
    let version = if tier.is_palette() {
        QUAD_FEC_CODEC_VERSION
    } else {
        version
    };
    let fec_level = if version == QUAD_FEC_CODEC_VERSION {
        fec_level.min(2)
    } else {
        DEFAULT_FEC_LEVEL
    };
    assert!(
        (1..=4).contains(&version),
        "unknown codec version {version}"
    );
    static CACHE: [OnceLock<GridLayout>; GRID_TIER_SLOTS * LAYOUT_SLOTS] =
        [const { OnceLock::new() }; GRID_TIER_SLOTS * LAYOUT_SLOTS];
    CACHE[tier.slot() * LAYOUT_SLOTS + layout_slot(version, tag_code, fec_level)]
        .get_or_init(|| build_layout(tier, version, tag_code, fec_level))
}

/// The fixed layout of a grid tier, codec version and tag code at FEC-1.
pub fn grid_layout_tagged(tier: GridTier, version: u8, tag_code: u8) -> &'static GridLayout {
    grid_layout_fec(tier, version, tag_code, DEFAULT_FEC_LEVEL)
}

/// The fixed layout of a grid tier and codec version, built once per (tier, version). v3 uses code A; use
/// [`grid_layout_tagged`] for code B.
pub fn grid_layout_version(tier: GridTier, version: u8) -> &'static GridLayout {
    grid_layout_tagged(tier, version, 0)
}

/// The fixed v3 layout of a grid tier for a tag code (0 = A, 1 = B).
pub fn grid_layout_tag(tier: GridTier, code: u8) -> &'static GridLayout {
    grid_layout_tagged(tier, APRILTAG_CODEC_VERSION, code)
}

/// The fixed layout of a grid tier at the current codec version (v2, ADR-0025; v4 for palette tiers).
pub fn grid_layout(tier: GridTier) -> &'static GridLayout {
    grid_layout_version(tier, CODEC_VERSION)
}

/// Grid tiers whose v1 or v2 grid size is `n` (a size identifies both tier and codec version).
pub fn grid_tier_for_size(n: usize) -> Vec<GridTier> {
    TIERS
        .iter()
        .filter(|s| {
            s.grid == n
                || (!s.tier.is_palette() && crate::types::V1_GRID[s.tier as usize - 1] == n)
        })
        .map(|s| s.tier)
        .collect()
}

/// Picture symbol for a packed cell value (colour-only tiers paint the full-cell glyph, shape 15).
pub fn cell_value_to_picture(layout: &GridLayout, v: u8) -> i16 {
    if layout.shape_bits == 0 {
        v as i16 * 16 + 15
    } else {
        v as i16
    }
}
/// Inverse of `cell_value_to_picture` for a decided picture symbol.
pub fn picture_to_cell_value(layout: &GridLayout, sym: u8) -> u8 {
    if layout.shape_bits == 0 { sym >> 4 } else { sym }
}

/// Position of codeword stream byte j: codeword j mod C at position floor(j / C), so the first C·207 stream bytes
/// are the (zero-filled) payload in order and adjacent bytes always belong to different codewords.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamPosition {
    pub codeword: usize,
    pub position: usize,
}

pub fn stream_position(j: usize, codewords: usize) -> StreamPosition {
    StreamPosition {
        codeword: j % codewords,
        position: j / codewords,
    }
}

/// Packs the codeword stream into cell values (color bits most significant), in permutation order. Bits beyond
/// `stream` (shorter than `stream_bytes`) read as zero.
pub fn stream_to_cells(stream: &[u8], layout: &GridLayout, padding: &mut Xorshift32) -> Vec<u8> {
    let bpc = layout.bits_per_cell as usize;
    let mut out = vec![0u8; layout.data_order.len()];
    let total_bits = layout.stream_bytes * 8;
    let mut bit = 0usize;
    for cell in out.iter_mut() {
        let mut v = 0u8;
        for _ in 0..bpc {
            let value = if bit < total_bits {
                stream
                    .get(bit >> 3)
                    .map_or(0, |b| (b >> (7 - (bit & 7))) & 1)
            } else {
                (padding.next_u32() & 1) as u8
            };
            v = (v << 1) | value;
            bit += 1;
        }
        *cell = v;
    }
    out
}

/// Inverse of `stream_to_cells` for the used cells (missing cells read as zero).
pub fn cells_to_stream(cells: &[u8], layout: &GridLayout) -> Vec<u8> {
    let bpc = layout.bits_per_cell as usize;
    let mut out = vec![0u8; layout.stream_bytes];
    let total_bits = layout.stream_bytes * 8;
    let mut bit = 0usize;
    for c in 0..layout.cells_used {
        let v = cells.get(c).copied().unwrap_or(0);
        for b in (0..bpc).rev() {
            if bit >= total_bits {
                break;
            }
            if (v >> b) & 1 != 0 {
                out[bit >> 3] |= 0x80 >> (bit & 7);
            }
            bit += 1;
        }
    }
    out
}

/// Cells (indices into the permutation order) that hold bits of stream byte j.
pub fn cells_of_byte(j: usize, bpc: usize) -> [usize; 2] {
    [(8 * j) / bpc, (8 * j + 7) / bpc]
}

/// Center cell of a calibration ramp patch and its gray level index.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RampCenter {
    pub cell: usize,
    pub level: usize,
}

/// Calibration frame content (spec §7.5): gray ramp patches plus every palette color in every shape.
#[derive(Clone, Debug)]
pub struct CalibrationLayout {
    /// Symbol (color · 16 + shape) per data cell, index y * n + x; -1 for ramp cells and non-data cells.
    pub symbols: Vec<i16>,
    /// Gray level index into `GRAY_RAMP` per cell (-1 when not a ramp cell).
    pub ramp: Vec<i8>,
    /// Center cell index of each ramp patch, and its gray level index.
    pub ramp_centers: Vec<RampCenter>,
}

pub const RAMP_PATCH: usize = 3;

fn build_calibration(tier: GridTier, version: u8, tag_code: u8) -> CalibrationLayout {
    let layout = grid_layout_tagged(tier, version, tag_code);
    let n = layout.n;
    let colors = tier_spec(tier).colors as u32;
    let mut symbols = vec![-1i16; n * n];
    let mut ramp = vec![-1i8; n * n];
    let mut centers = Vec::new();
    let rows = [
        (n as f64 * 0.27).round() as usize,
        (n as f64 * 0.7).round() as usize,
    ];
    for (band, &row) in rows.iter().enumerate() {
        for level in 0..GRAY_RAMP.len() {
            // The second band runs the ramp in reverse so each level appears at two distinct positions.
            let slot = if band == 0 {
                level
            } else {
                GRAY_RAMP.len() - 1 - level
            };
            let x0 = 10 + slot * 8;
            for dy in 0..RAMP_PATCH {
                for dx in 0..RAMP_PATCH {
                    let idx = (row + dy) * n + x0 + dx;
                    debug_assert!(
                        layout.kind[idx] == CellKind::Data as u8,
                        "ramp patch overlaps a reserved cell"
                    );
                    ramp[idx] = level as i8;
                }
            }
            centers.push(RampCenter {
                cell: (row + 1) * n + x0 + 1,
                level,
            });
        }
    }
    let mut rng = Xorshift32::new(seed_from(&[
        SeedPart::Bytes(b"facet/v1/calibration"),
        SeedPart::U32(tier as u32),
    ]));
    for i in 0..n * n {
        if layout.kind[i] == CellKind::Data as u8 && ramp[i] == -1 {
            symbols[i] = if layout.shape_bits == 0 {
                (rng.below(colors) * 16 + 15) as i16
            } else {
                rng.below(colors * 16) as i16
            };
        }
    }
    CalibrationLayout {
        symbols,
        ramp,
        ramp_centers: centers,
    }
}

/// The calibration-frame layout of a grid tier, codec version and tag code, built once per combination.
pub fn calibration_layout_tagged(tier: GridTier, version: u8, tag_code: u8) -> &'static CalibrationLayout {
    let version = if tier.is_palette() {
        QUAD_FEC_CODEC_VERSION
    } else {
        version
    };
    assert!(
        (1..=4).contains(&version),
        "unknown codec version {version}"
    );
    static CACHE: [OnceLock<CalibrationLayout>; GRID_TIER_SLOTS * LAYOUT_SLOTS] =
        [const { OnceLock::new() }; GRID_TIER_SLOTS * LAYOUT_SLOTS];
    CACHE[tier.slot() * LAYOUT_SLOTS + layout_slot(version, tag_code, DEFAULT_FEC_LEVEL)]
        .get_or_init(|| build_calibration(tier, version, tag_code))
}

/// The calibration-frame layout of a grid tier and codec version, built once per (tier, version). v3 uses
/// code A; use [`calibration_layout_tagged`] for code B.
pub fn calibration_layout_version(tier: GridTier, version: u8) -> &'static CalibrationLayout {
    calibration_layout_tagged(tier, version, 0)
}

/// The calibration-frame layout of a grid tier for a v3 tag code (0 = A, 1 = B).
pub fn calibration_layout_tag(tier: GridTier, code: u8) -> &'static CalibrationLayout {
    calibration_layout_tagged(tier, APRILTAG_CODEC_VERSION, code)
}

/// The calibration-frame layout of a grid tier at the current codec version (v2).
pub fn calibration_layout(tier: GridTier) -> &'static CalibrationLayout {
    calibration_layout_version(tier, CODEC_VERSION)
}
