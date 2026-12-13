/**
 * Facet grid geometry (spec §7.2) and the mapping between frame payload bytes and cells (spec §7.4, §7.5).
 *
 * Coordinates: cell (x, y) covers [x, x+1] × [y, y+1] in grid units; the grid spans [0, N]² and is surrounded by
 * a quiet zone of QUIET_CELLS background cells.
 *
 * Anchors (8 × 8 cells at each corner) are concentric square bands one cell wide. Band d (Chebyshev distance d
 * from the anchor's outer edge, d = 0..3; band 3 is the central 2 × 2) is light or dark per ANCHOR_BANDS. The
 * outer two bands are always light, dark; the inner two identify the corner.
 *
 * Deviation from spec §7.2 ("ring count 3/4/5/6"): six rings inside an 8-cell anchor need bands ≤ 0.36 cells
 * wide, which a camera blur of σ ≥ 0.25 cell erases (contrast < 3%). Facet keeps 8 × 8 concentric-square
 * anchors with one-cell bands and identifies the corner by the run pattern *between* the two band-0 squares,
 * which is visible even where band 0 merges with the adjacent data region:
 *   TL  D1 L4 D1        TR  D1 L1 D2 L1 D1        BR  D2 L2 D2        BL  D6
 * Along any line through the center of concentric squares the run lengths scale uniformly, so the ratios hold
 * under rotation and perspective. TL has a 4 × 4 light center that receivers use as their white reference.
 *
 * Codec v2 (ADR-0025) adds one 6 × 6 mid-edge anchor at the midpoint of each edge, just inside the header
 * strips (top: rows 2–7, bottom: rows N−8…N−3, left: cols 2–7, right: cols N−8…N−3, all centered on the edge
 * midpoint). All four share bands [1, 0, 1], so a line through the center reads L D1 L2 D1 L — interior runs
 * [1, 2, 1]. The pattern is deliberately distinct from every corner interior (see detect.ts: the
 * (unit, erosion) least-squares fit of [1, 2, 1] to a corner template needs erosion |2e| ≈ 0.67·u, and the
 * detector's erosion-penalized template score rejects such fits in favour of the exact mid fit). The mids let
 * the receiver measure each edge's position directly and fit the homography to eight points instead of four,
 * and a frame whose corners are degraded can still be bounded from the mids alone. Growing the grid (v1
 * 112/144 → v2 120/152) pays for the 4 × 36 lock cells: v2 spares are 1696 / 1938 / 2354 data cells for
 * T1/T2/T3 (v1 spares were 16 / 258 / 162, so a perimeter ring or extra 8 × 8 anchors did not fit).
 */
import type { FecLevel, Tier } from "./types";
import { APRILTAG_CODEC_VERSION, CODEC_VERSION, QUAD_FEC_CODEC_VERSION } from "./header";
import { DEFAULT_FEC_LEVEL, FEC_RS_K, TIERS, V1_GRID, isPaletteTier, symbolSizeFor, type GridTier } from "./tiers";
import { Xorshift32, seedFrom, shuffleInPlace } from "./random";
import { GRAY_RAMP } from "./palette";
import { CODE_A_IDS, CODE_B_IDS, tagDark } from "./tag36h11";

export const QUIET_CELLS = 2;
export const ANCHOR_CELLS = 8;

export type Corner = 0 | 1 | 2 | 3; // TL, TR, BR, BL
export const CORNER_NAMES = ["TL", "TR", "BR", "BL"] as const;

/** Light (1) / dark (0) for bands 0 (outer) … 3 (center 2 × 2), per corner. */
export const ANCHOR_BANDS: readonly (readonly [number, number, number, number])[] = [
  [1, 0, 1, 1], // TL
  [1, 0, 1, 0], // TR
  [1, 0, 0, 1], // BR
  [1, 0, 0, 0], // BL
];

/**
 * Run lengths (in cells) of the 6-cell interior between the two band-0 squares along a line through the center.
 * The interior always starts and ends dark and alternates dark/light.
 */
export function anchorInteriorRuns(corner: Corner): number[] {
  const b = ANCHOR_BANDS[corner] as readonly number[];
  const seq = [b[1], b[2], b[3], b[3], b[2], b[1]] as number[];
  const runs: number[] = [];
  let prev = -1;
  for (const v of seq) {
    if (v === prev) runs[runs.length - 1] = (runs[runs.length - 1] as number) + 1;
    else runs.push(1);
    prev = v;
  }
  return runs;
}

/** Interior run templates indexed by corner. */
export const ANCHOR_INTERIOR_RUNS: readonly (readonly number[])[] = [0, 1, 2, 3].map((c) => anchorInteriorRuns(c as Corner));

/** Which sides of each anchor face the quiet zone: [x side (-1 or +1), y side (-1 or +1)]. */
export const ANCHOR_QUIET_SIDES: readonly (readonly [number, number])[] = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

/** Codec v2 mid-edge anchors (ADR-0025): 6 × 6 cells, one per edge midpoint. */
export const MID_CELLS = 6;
/** Light (1) / dark (0) for bands 0 (outer) … 2 (center 2 × 2) of a mid-edge anchor. */
export const MID_BANDS: readonly [number, number, number] = [1, 0, 1];
/** Interior run lengths (cells) along a line through a mid-edge anchor's center: D1 L2 D1. */
export const MID_INTERIOR_RUNS: readonly number[] = [1, 2, 1];
/** Mid-edge anchor origins (top, right, bottom, left) for an N-cell grid, as [x0, y0] cell origins. */
export function midAnchorOrigins(n: number): readonly (readonly [number, number])[] {
  const h = n / 2 - MID_CELLS / 2;
  return [
    [h, 2],
    [n - 2 - MID_CELLS, h],
    [h, n - 2 - MID_CELLS],
    [2, h],
  ];
}
/** Mid-edge anchor centers in grid units, by edge (top, right, bottom, left). */
export function midCenterPoints(n: number): [number, number][] {
  const h = n / 2;
  return [
    [h, 5],
    [n - 5, h],
    [h, n - 5],
    [5, h],
  ];
}

export const enum CellKind {
  Data = 0,
  Anchor = 1,
  HeaderTop = 2,
  HeaderBottom = 3,
}

export interface GridLayout {
  readonly tier: GridTier;
  /** Codec version of this layout (1 = corner anchors only; 2 = + mid-edge lock anchors; 3 = v2 with AprilTag corners; 4 = v2 geometry, palette/FEC). */
  readonly version: 1 | 2 | 3 | 4;
  /** Negotiated inner-FEC level (v4; FEC-1 for v1–v3). */
  readonly fecLevel: FecLevel;
  /** Palette size of this tier (2/4/8). */
  readonly colors: number;
  /** Shape bits per cell: 4 for T1–T3, 0 for colour-only Mono/Quad/Octal. */
  readonly shapeBits: number;
  /** Inner RS dimension k for this layout's FEC level. */
  readonly rsK: number;
  /**
   * AprilTag code (0 = A, 1 = B) whose tag IDs are painted in the corner zones of a v3 layout; 0 for v1/v2
   * (no tags). The tag IDs at the corners, in TL, TR, BR, BL order.
   */
  readonly tagCode: 0 | 1;
  readonly tagIds: readonly [number, number, number, number];
  readonly n: number;
  /** CellKind per cell, index y * n + x. */
  readonly kind: Uint8Array;
  /** Anchor cells: 1 light, 0 dark (0 for non-anchor cells). */
  readonly anchorLight: Uint8Array;
  /** Header strip cells in bit order (row-major within the strip). */
  readonly headerTop: Int32Array;
  readonly headerBottom: Int32Array;
  /** Data cells in the tier's fixed pseudo-random permutation order. */
  readonly dataOrder: Int32Array;
  /** Anchor centers in grid units, by corner. */
  readonly anchorCenters: readonly (readonly [number, number])[];
  /** Mid-edge anchor centers in grid units, by edge (top, right, bottom, left); empty for v1. */
  readonly midCenters: readonly (readonly [number, number])[];
  readonly bitsPerCell: number;
  readonly codewords: number;
  /** Cells that carry codeword bits (the rest of `dataOrder` is padding). */
  readonly cellsUsed: number;
  /** Bytes in the interleaved codeword stream (codewords × 255). */
  readonly streamBytes: number;
  /** Systematic bytes (codewords × 207); the payload occupies the first T of them. */
  readonly systematicBytes: number;
  readonly symbolSize: number;
}

const cache = new Map<string, GridLayout>();

/**
 * The grid layout for a tier and codec version (default: current). v1 layouts are the pre-ADR-0025 grids
 * (112/144, corner anchors only); v2 layouts are the larger grids with a mid-edge lock anchor on each edge;
 * v3 layouts are v2 geometry with the four 8x8 corner zones painted as tag36h11 tags (code A by default,
 * `tagCode` selects A/B). The grid size alone identifies v1 only — v2 and v3 share 120/152, so the header
 * version nibble is the authority; `gridLayout(tier, gridVersionForSize(n, headerVersion), tagCode)`.
 */
export function gridLayout(tier: GridTier, version: 1 | 2 | 3 | 4 = CODEC_VERSION, tagCode: 0 | 1 = 0, fecLevel: FecLevel = DEFAULT_FEC_LEVEL): GridLayout {
  // Palette tiers exist only under v4; v1–v3 layouts are always FEC-1.
  if (isPaletteTier(tier)) version = QUAD_FEC_CODEC_VERSION;
  if (version !== QUAD_FEC_CODEC_VERSION) fecLevel = DEFAULT_FEC_LEVEL;
  const key = `${tier}v${version}${version === 3 ? (tagCode === 0 ? "A" : "B") : ""}${version === QUAD_FEC_CODEC_VERSION ? `f${fecLevel}` : ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const spec = TIERS[tier];
  const n = version === 1 ? V1_GRID[tier as 1 | 2 | 3] : spec.grid;
  const kind = new Uint8Array(n * n);
  const anchorLight = new Uint8Array(n * n);
  const tagIds = (version === 3 ? (tagCode === 0 ? CODE_A_IDS : CODE_B_IDS) : [0, 0, 0, 0]) as readonly [
    number,
    number,
    number,
    number,
  ];
  const origins: [number, number][] = [
    [0, 0],
    [n - ANCHOR_CELLS, 0],
    [n - ANCHOR_CELLS, n - ANCHOR_CELLS],
    [0, n - ANCHOR_CELLS],
  ];
  origins.forEach(([ox, oy], corner) => {
    const bands = ANCHOR_BANDS[corner] as readonly number[];
    for (let ay = 0; ay < ANCHOR_CELLS; ay++) {
      for (let ax = 0; ax < ANCHOR_CELLS; ax++) {
        const d = Math.min(ax, ANCHOR_CELLS - 1 - ax, ay, ANCHOR_CELLS - 1 - ay);
        const idx = (oy + ay) * n + ox + ax;
        kind[idx] = CellKind.Anchor;
        // v3: the corner zone is a tag36h11 tag (border + 6x6 data cells); the tag's dark cells are the
        // anchor's dark cells, so `baseSource`/`anchorCalibration`/`refine` keep working unchanged.
        anchorLight[idx] = version === 3 ? (tagDark(tagIds[corner] as number, ay, ax) ? 0 : 1) : (bands[d] as number);
      }
    }
  });
  // Codec v2/v3: a 6 × 6 mid-edge anchor on each edge midpoint (ADR-0025). The mid anchors are Anchor-kind cells,
  // so rendering (grid.ts `frame`), the known-structure model (decode.ts `baseSource`, refine.ts `levels`) and
  // calibration all pick them up from `anchorLight` with no further changes.
  if (version >= 2) {
    for (const [ox, oy] of midAnchorOrigins(n)) {
      for (let ay = 0; ay < MID_CELLS; ay++) {
        for (let ax = 0; ax < MID_CELLS; ax++) {
          const d = Math.min(ax, MID_CELLS - 1 - ax, ay, MID_CELLS - 1 - ay);
          const idx = (oy + ay) * n + ox + ax;
          if (kind[idx] !== CellKind.Data) throw new Error(`tier ${tier}: mid-edge anchor overlaps a reserved cell`);
          kind[idx] = CellKind.Anchor;
          anchorLight[idx] = MID_BANDS[d] as number;
        }
      }
    }
  }
  const top: number[] = [];
  const bottom: number[] = [];
  for (let r = 0; r < 2; r++) {
    for (let x = 9; x <= n - 10; x++) {
      const t = r * n + x;
      const b = (n - 2 + r) * n + x;
      kind[t] = CellKind.HeaderTop;
      kind[b] = CellKind.HeaderBottom;
      top.push(t);
      bottom.push(b);
    }
  }
  const data: number[] = [];
  for (let i = 0; i < n * n; i++) if (kind[i] === CellKind.Data) data.push(i);
  const dataOrder = Int32Array.from(data);
  shuffleInPlace(dataOrder, new Xorshift32(seedFrom(new TextEncoder().encode("facet/v1/cells"), tier)));

  const bpc = spec.bitsPerCell;
  const streamBytes = spec.codewords * spec.rsN;
  const cellsUsed = Math.ceil((streamBytes * 8) / bpc);
  if (cellsUsed > dataOrder.length) throw new Error(`tier ${tier}: ${cellsUsed} cells needed, ${dataOrder.length} available`);
  const rsK = FEC_RS_K[fecLevel];
  const symbolSize = symbolSizeFor(tier, fecLevel);
  if (spec.codewords * rsK < symbolSize) throw new Error(`tier ${tier}: symbol does not fit the codewords`);
  const half = ANCHOR_CELLS / 2;
  const layout: GridLayout = {
    tier,
    version,
    fecLevel,
    colors: spec.colors,
    shapeBits: spec.shapeBits,
    rsK,
    tagCode,
    tagIds,
    n,
    kind,
    anchorLight,
    headerTop: Int32Array.from(top),
    headerBottom: Int32Array.from(bottom),
    dataOrder,
    anchorCenters: [
      [half, half],
      [n - half, half],
      [n - half, n - half],
      [half, n - half],
    ],
    midCenters: version >= 2 ? midCenterPoints(n) : [],
    bitsPerCell: bpc,
    codewords: spec.codewords,
    cellsUsed,
    streamBytes,
    systematicBytes: spec.codewords * rsK,
    symbolSize,
  };
  cache.set(key, layout);
  return layout;
}

/** Grid tiers whose grid size is `n` (120 → T1/T2/Mono, 152 → T3/Quad/Octal; the header tier disambiguates). */
export function gridTierForSize(n: number): GridTier[] {
  return ([1, 2, 3, 6, 7, 8] as const).filter((t) => TIERS[t].grid === n || (t <= 3 && V1_GRID[t as 1 | 2 | 3] === n));
}

export function isGridTier(t: Tier): t is GridTier {
  return t === 1 || t === 2 || t === 3 || t === 6 || t === 7 || t === 8;
}

/** Picture symbol for a packed cell value: colour+shape tiers pack colour·16+shape directly; colour-only palette tiers paint the full-cell glyph (shape 15). */
export function cellValueToPicture(layout: GridLayout, v: number): number {
  return layout.shapeBits === 0 ? v * 16 + 15 : v;
}
/** Inverse of `cellValueToPicture` for a decided picture symbol. */
export function pictureToCellValue(layout: GridLayout, sym: number): number {
  return layout.shapeBits === 0 ? sym >> 4 : sym;
}

/**
 * Codeword stream byte j belongs to codeword j mod C at position floor(j / C), so the first C·207 stream bytes are
 * the (zero-filled) payload in order and adjacent bytes always belong to different codewords.
 */
export function streamPosition(j: number, codewords: number): { codeword: number; position: number } {
  return { codeword: j % codewords, position: Math.floor(j / codewords) };
}

/** Packs the codeword stream into cell values (color bits most significant), in permutation order. */
export function streamToCells(stream: Uint8Array, layout: GridLayout, padding: Xorshift32): Uint8Array {
  const bpc = layout.bitsPerCell;
  const out = new Uint8Array(layout.dataOrder.length);
  const totalBits = layout.streamBytes * 8;
  let bit = 0;
  for (let c = 0; c < out.length; c++) {
    let v = 0;
    for (let b = 0; b < bpc; b++, bit++) {
      const value = bit < totalBits ? ((stream[bit >> 3] as number) >> (7 - (bit & 7))) & 1 : padding.next() & 1;
      v = (v << 1) | value;
    }
    out[c] = v;
  }
  return out;
}

/** Inverse of streamToCells for the used cells. */
export function cellsToStream(cells: Uint8Array, layout: GridLayout): Uint8Array {
  const bpc = layout.bitsPerCell;
  const out = new Uint8Array(layout.streamBytes);
  const totalBits = layout.streamBytes * 8;
  let bit = 0;
  for (let c = 0; c < layout.cellsUsed; c++) {
    const v = cells[c] as number;
    for (let b = bpc - 1; b >= 0 && bit < totalBits; b--, bit++) {
      if ((v >> b) & 1) out[bit >> 3] = (out[bit >> 3] as number) | (0x80 >> (bit & 7));
    }
  }
  return out;
}

/** Cells (indices into the permutation order) that hold bits of stream byte j. */
export function cellsOfByte(j: number, bpc: number): [number, number] {
  return [Math.floor((8 * j) / bpc), Math.floor((8 * j + 7) / bpc)];
}

/** Calibration frame content (spec §7.5): gray ramp patches plus every palette color in every shape. */
export interface CalibrationLayout {
  /** Symbol (color · 16 + shape) per data cell, index y * n + x; -1 for ramp cells and non-data cells. */
  readonly symbols: Int16Array;
  /** Gray level index into GRAY_RAMP per cell (-1 when not a ramp cell). */
  readonly ramp: Int8Array;
  /** Center cell index of each ramp patch, and its gray level index. */
  readonly rampCenters: readonly { cell: number; level: number }[];
}

const calCache = new Map<string, CalibrationLayout>();
export const RAMP_PATCH = 3;

export function calibrationLayout(
  tier: GridTier,
  version: 1 | 2 | 3 | 4 = CODEC_VERSION,
  tagCode: 0 | 1 = 0,
): CalibrationLayout {
  if (isPaletteTier(tier)) version = QUAD_FEC_CODEC_VERSION;
  const key = `${tier}v${version}${version === 3 ? (tagCode === 0 ? "A" : "B") : ""}`;
  const hit = calCache.get(key);
  if (hit) return hit;
  const layout = gridLayout(tier, version, tagCode);
  const n = layout.n;
  const colors = TIERS[tier].colors;
  const symbols = new Int16Array(n * n).fill(-1);
  const ramp = new Int8Array(n * n).fill(-1);
  const centers: { cell: number; level: number }[] = [];
  const rows = [Math.round(n * 0.27), Math.round(n * 0.7)];
  rows.forEach((row, band) => {
    GRAY_RAMP.forEach((_, level) => {
      // The second band runs the ramp in reverse so each level appears at two distinct positions.
      const slot = band === 0 ? level : GRAY_RAMP.length - 1 - level;
      const x0 = 10 + slot * 8;
      for (let dy = 0; dy < RAMP_PATCH; dy++) {
        for (let dx = 0; dx < RAMP_PATCH; dx++) {
          const idx = (row + dy) * n + x0 + dx;
          if (layout.kind[idx] !== CellKind.Data) throw new Error("ramp patch overlaps a reserved cell");
          ramp[idx] = level;
        }
      }
      centers.push({ cell: (row + 1) * n + x0 + 1, level });
    });
  });
  const rng = new Xorshift32(seedFrom(new TextEncoder().encode("facet/v1/calibration"), tier));
  for (let i = 0; i < n * n; i++) {
    if (layout.kind[i] === CellKind.Data && ramp[i] === -1) {
      // Colour-only palette tiers calibrate full-cell colours only (shape 15).
      symbols[i] = layout.shapeBits === 0 ? rng.below(colors) * 16 + 15 : rng.below(colors * 16);
    }
  }
  const cal: CalibrationLayout = { symbols, ramp, rampCenters: centers };
  calCache.set(key, cal);
  return cal;
}
