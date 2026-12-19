/**
 * Anchor detection and homography estimation for Facet grid frames (spec §7.6 step 2).
 *
 * 1. Linear-light luma of the camera image, binarized against a local mean (integral image) with an absolute
 *    floor relative to the image's white level, so blurred one-cell dark bands stay dark.
 * 2. Every row is run-length encoded and searched for "light, interior, light" where the interior matches one of
 *    the four anchor interiors (layout.ts) by run ratios. Each row hit is cross-checked with a vertical scan
 *    through its center and a second horizontal scan through the vertical center, which rejects lines that do
 *    not pass through the anchor's central 2 × 2 cells. Verified hits are clustered per corner type.
 * 3. Candidate corner sets (one cluster per corner) are ranked by hit count and checked for convex geometry and
 *    consistent cell size; the grid size N is inferred from anchor spacing (and confirmed by the header later).
 * 4. Homography from the four anchor centers (DLT), then refined: along lines through each anchor center the
 *    receiver finds the band-1 → band-0 edges at ±3 cells with sub-pixel interpolation and re-centers the anchor.
 *
 * Codec v2 (ADR-0025) adds a 6 × 6 mid-edge lock anchor on each edge, interior runs [1, 2, 1]. Mid anchors are
 * found by the same row scan with their own template, clustered separately, and attached to a corner set when
 * they sit at the predicted edge midpoint with a fitted unit matching the corners'. The homography is then
 * fitted to eight points (least squares), so each edge's position is measured directly instead of extrapolated
 * from the corners. When no complete corner set exists but all four mids are found, the frame is bounded from
 * the mids alone (corners derived, all four rotations tried; the header CRC disambiguates the rotation).
 *
 * Corner/mid classification is by fitted unit, not by fit residual: [1, 2, 1] is an exact (unit, erosion) fit
 * of the [1, 4, 1] and [2, 2, 2] corner templates (at 0.6× and 0.75× the true unit), so under blur no per-row
 * score separates them — an erosion penalty was tried and misclassified blurred corners as mids, breaking
 * detection outright. The row scan therefore emits corner and mid matches independently (a window can yield
 * both), and `attachMids` / `midOnlySets` gate mids on unit agreement with the corner set (or with each
 * other), which rejects the 0.6×/1.67× misfits.
 */
import type { RgbaImage } from "./types";
import { SRGB_TO_LINEAR_8 } from "./palette";
import { ANCHOR_CELLS, ANCHOR_INTERIOR_RUNS, MID_INTERIOR_RUNS, midCenterPoints, type Corner } from "./layout";
import { TIERS, V1_GRID, gridVersionForSize } from "./tiers";
import { homographyFrom4, homographyFromPoints, project, type Homography } from "./homography";

export interface LumaPlane {
  readonly width: number;
  readonly height: number;
  /** Linear-light luma (Rec. 709 weights over sRGB-decoded channels), 0..1. */
  readonly data: Float32Array;
}

export interface CornerSet {
  /** Image positions of the TL, TR, BR, BL anchor centers. */
  readonly points: readonly (readonly [number, number])[];
  /** Mean cell size in pixels estimated from the anchors' run lengths. */
  readonly unit: number;
  readonly score: number;
  /**
   * Image positions of the mid-edge lock anchors (top, right, bottom, left); null where not found. Present
   * only on v2 frames; the homography is fitted to the corners plus every mid listed here.
   */
  readonly mids: readonly (readonly [number, number] | null)[];
  /**
   * Codec version this set was detected under (Phase 4): 3 for AprilTag sets (tag corners), undefined for
   * finder sets (the version is then implied by the grid size). A set with version 3 is sampled with the
   * v3 layout of its `tagCode`.
   */
  readonly version?: 1 | 2 | 3;
  /** AprilTag code (0 = A, 1 = B) of a version-3 set; the v3 layout is painted with that code's tag IDs. */
  readonly tagCode?: 0 | 1;
  /**
   * Tag-corner fit residual (px) of a version-3 set, from `fitTagPose` — the tag corner error the
   * backchannel reports. Undefined for finder sets (the receiver measures `homographyCornerError`).
   */
  readonly tagCornerErrorPx?: number;
}

/** A clustered anchor hit (centre, fitted unit, hit count), as the detector reports it after a scan. */
export interface AnchorCluster {
  readonly x: number;
  readonly y: number;
  readonly unit: number;
  readonly w: number;
}

/** Anchor identity: 0–3 = corner (TL, TR, BR, BL), 4 = mid-edge lock anchor (ADR-0025). */
export type AnchorId = Corner | 4;
export const MID_ID: AnchorId = 4;

interface Match {
  a: number;
  b: number;
  id: AnchorId;
  unit: number;
  err: number;
}

interface Cluster {
  id: AnchorId;
  sx: number;
  sy: number;
  su: number;
  w: number;
}

/** All grid sizes, v1 and v2 (a size identifies the codec version). */
const GRID_SIZES: readonly number[] = Array.from(new Set([V1_GRID[1], V1_GRID[3], TIERS[1].grid, TIERS[3].grid])).sort((a, b) => a - b);
const MIN_UNIT_PX = 2.5;
/** Largest per-run deviation (in cells) from an anchor template after fitting unit and erosion. */
const MAX_RUN_ERROR = 0.5;
/** Binarization windows as divisors of the shorter image side (radius = side / divisor), tried in order. */
const BIN_WINDOW_DIVISORS: readonly number[] = [64, 20];
/** Bounds the work on adversarial images (each row hit costs up to four line scans). */
const MAX_ROW_HITS = 60000;
const MAX_CLUSTERS = 4096;
/** Hits after which an anchor cluster stops accepting more (its center is already well averaged). */
const SATURATED_HITS = 24;

/** Linear luma of an RGBA image. */
export function linearLuma(img: RgbaImage, out?: Float32Array): LumaPlane {
  const n = img.width * img.height;
  const data = out && out.length === n ? out : new Float32Array(n);
  const d = img.data;
  const t = SRGB_TO_LINEAR_8;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    data[i] = 0.2126 * (t[d[p] as number] as number) + 0.7152 * (t[d[p + 1] as number] as number) + 0.0722 * (t[d[p + 2] as number] as number);
  }
  return { width: img.width, height: img.height, data };
}

/** Bilinear luma sample at continuous pixel coordinates (pixel i spans [i, i + 1]). NaN outside. */
export function sampleLuma(l: LumaPlane, u: number, v: number): number {
  const x = u - 0.5;
  const y = v - 0.5;
  if (!(x >= 0 && y >= 0 && x <= l.width - 1 && y <= l.height - 1)) return NaN;
  const x0 = Math.min(Math.floor(x), l.width - 2 < 0 ? 0 : l.width - 2);
  const y0 = Math.min(Math.floor(y), l.height - 2 < 0 ? 0 : l.height - 2);
  const fx = x - x0;
  const fy = y - y0;
  const w = l.width;
  const i = y0 * w + x0;
  const d = l.data;
  const x1 = l.width > 1 ? 1 : 0;
  const y1 = l.height > 1 ? w : 0;
  const a = d[i] as number;
  const b = d[i + x1] as number;
  const c = d[i + y1] as number;
  const e = d[i + y1 + x1] as number;
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + e) * fx * fy;
}

/** Run-length encoding of a binary line. */
class Runs {
  start: Int32Array;
  len: Int32Array;
  val: Uint8Array;
  count = 0;
  constructor(cap: number) {
    this.start = new Int32Array(cap);
    this.len = new Int32Array(cap);
    this.val = new Uint8Array(cap);
  }
  encode(bin: Uint8Array, offset: number, stride: number, n: number): void {
    if (this.start.length < n + 1) {
      this.start = new Int32Array(n + 1);
      this.len = new Int32Array(n + 1);
      this.val = new Uint8Array(n + 1);
    }
    let c = 0;
    let prev = -1;
    for (let i = 0; i < n; i++) {
      const v = bin[offset + i * stride] as number;
      if (v !== prev) {
        this.start[c] = i;
        this.len[c] = 1;
        this.val[c] = v;
        c++;
        prev = v;
      } else {
        this.len[c - 1] = (this.len[c - 1] as number) + 1;
      }
    }
    this.count = c;
  }
}

/**
 * Fits the interior runs x_j (alternating dark, light, …, dark) to template t: x_j = t_j·u + s_j·2e, where s_j is
 * −1 for dark and +1 for light runs. `e` is the binarization erosion of dark bands (blur turns one-cell dark bands
 * into shallow dips that a local threshold cuts narrower; |2e| ≤ 0.7u). Returns the unit and the worst relative
 * residual, or null.
 */
function fitInterior(r: Runs, first: number, t: readonly number[]): { u: number; err: number; sum: number } | null {
  const m = t.length;
  let u: number;
  let e2 = 0;
  if (m === 1) {
    u = (r.len[first] as number) / (t[0] as number);
  } else {
    // Least squares in (u, 2e).
    let suu = 0;
    let sue = 0;
    let see = 0;
    let bu = 0;
    let be = 0;
    for (let j = 0; j < m; j++) {
      const tj = t[j] as number;
      const sj = j % 2 === 0 ? -1 : 1;
      const x = r.len[first + j] as number;
      suu += tj * tj;
      sue += tj * sj;
      see += 1;
      bu += tj * x;
      be += sj * x;
    }
    const det = suu * see - sue * sue;
    if (!(det > 1e-9)) return null;
    u = (bu * see - be * sue) / det;
    e2 = (suu * be - sue * bu) / det;
    if (!(u > 0)) return null;
    const lim = 0.7 * u;
    if (e2 > lim || e2 < -lim) {
      // Clamp the erosion and refit the unit alone.
      e2 = Math.max(-lim, Math.min(lim, e2));
      let num = 0;
      for (let j = 0; j < m; j++) num += (t[j] as number) * ((r.len[first + j] as number) - (j % 2 === 0 ? -1 : 1) * e2);
      u = num / suu;
    }
  }
  if (!(u > 0)) return null;
  let max = 0;
  let sum = 0;
  for (let j = 0; j < m; j++) {
    const pred = (t[j] as number) * u + (j % 2 === 0 ? -1 : 1) * e2;
    const err = Math.abs((r.len[first + j] as number) - pred) / u;
    sum += err;
    if (err > max) max = err;
  }
  return { u, err: max, sum };
}

/**
 * Flanking-run and dark-run checks for a candidate interior match: the light runs on either side must be at
 * least 0.45u and at most `flankCap`·u (the shorter one), and wide dark runs must be genuinely dark (rejects
 * dim glyph areas in the data region). Mid matches use a looser cap (4u): an edge mid's outward flank
 * legitimately extends into the header strip and quiet zone, and the 2.6u cap rejected its diagonal
 * cross-checks whenever the adjacent header/data cells were light.
 */
function passesGuards(r: Runs, i: number, last: number, m: number, u: number, lumaAt: (i: number) => number, white: number, flankCap = 2.6): boolean {
  const la = r.len[i] as number;
  const lb = r.len[last] as number;
  if (la < 0.45 * u || lb < 0.45 * u || Math.min(la, lb) > flankCap * u) return false;
  for (let j = 0; j < m; j += 2) {
    const s = r.start[i + 1 + j] as number;
    const l = r.len[i + 1 + j] as number;
    if (l < 2 * u) continue;
    let acc = 0;
    for (let k = 0; k < l; k++) acc += lumaAt(s + k);
    if (acc / l > 0.3 * white) return false;
  }
  return true;
}

/**
 * Finds anchor-interior patterns in a run-length encoded line. `lumaAt(i)` gives the line's luma. Emits corner
 * matches (best of the four corner templates by fit residual — exactly the v1 behaviour) and, independently,
 * mid-edge lock anchor matches (the [1, 2, 1] template, ADR-0025).
 *
 * The two classifications deliberately never compete: the mid interior [1, 2, 1] is an exact (unit, erosion)
 * fit of the TL [1, 4, 1] template (u′ = 0.6·u) and of the BR [2, 2, 2] template (u′ = 0.75·u), and a corner
 * fits the mid template with u′ = 1.67·u — so under blur, where the fitted erosion is large, no per-row score
 * can tell a corner from a mid (an erosion penalty was tried and misclassified blurred corners as mids,
 * breaking detection outright). The separation happens later, by fitted unit: a corner set's unit u is known
 * from its corners, and only mid hits whose fitted unit is within 1.4× of u are attached (`attachMids`); a
 * corner row misread as a mid reports 1.67·u and is rejected there. A window can therefore emit both a corner
 * match and a mid match; the cross-checks and the unit gate sort out which one is real.
 */
function findMatches(r: Runs, lumaAt: (i: number) => number, white: number, maxUnit: number, out: Match[]): void {
  const cnt = r.count;
  for (let i = 0; i + 2 < cnt; i++) {
    if (r.val[i] !== 1) continue;
    for (const m of [1, 3, 5]) {
      const last = i + m + 1;
      if (last >= cnt) break;
      const a = r.start[i + 1] as number;
      const b = r.start[last] as number;
      const span = b - a;
      // Smallest interior total for this run count (the mid anchor's 4 cells for m = 3; 6 otherwise).
      const minSum = m === 3 ? 4 : 6;
      if (span < minSum * MIN_UNIT_PX * 0.7 || span > 6 * maxUnit) continue;
      let best: Corner | -1 = -1;
      let bestErr = Infinity;
      let bestU = 0;
      for (let c = 0; c < 4; c++) {
        const t = ANCHOR_INTERIOR_RUNS[c] as readonly number[];
        if (t.length !== m) continue;
        const f = fitInterior(r, i + 1, t);
        if (!f || f.err > MAX_RUN_ERROR || f.sum >= bestErr) continue;
        bestErr = f.sum;
        best = c as Corner;
        bestU = f.u;
      }
      if (best !== -1 && bestU >= MIN_UNIT_PX && bestU <= maxUnit && passesGuards(r, i, last, m, bestU, lumaAt, white)) {
        out.push({ a, b, id: best, unit: bestU, err: bestErr });
      }
      if (m === 3) {
        const f = fitInterior(r, i + 1, MID_INTERIOR_RUNS);
        if (f && f.err <= MAX_RUN_ERROR && f.u >= MIN_UNIT_PX && f.u <= maxUnit && passesGuards(r, i, last, m, f.u, lumaAt, white, 4)) {
          out.push({ a, b, id: MID_ID, unit: f.u, err: f.sum });
        }
      }
    }
  }
}

export class GridDetector {
  private lumaBuf: Float32Array | null = null;
  private binBuf: Uint8Array | null = null;
  private integral: Float64Array | null = null;
  private readonly rowRuns = new Runs(2048);
  private readonly lineRuns = new Runs(512);
  private colBin = new Uint8Array(512);
  private colLuma = new Float32Array(512);

  /** Luma plane of the most recent `detect` call. */
  luma: LumaPlane | null = null;

  /**
   * Mid-edge lock anchor clusters of the most recent `detect` call (centre, fitted unit, hit count).
   * The AprilTag path (Phase 4) attaches these to a tag-derived corner set: the mids are found by the same
   * row scan whether or not any corner set exists, so a v3 frame still reports its mids here.
   */
  midClusters: AnchorCluster[] = [];

  detect(img: RgbaImage): CornerSet[] {
    const W = img.width;
    const H = img.height;
    if (!(W >= 32 && H >= 32) || img.data.length < W * H * 4) return [];
    const n = W * H;
    if (!this.lumaBuf || this.lumaBuf.length !== n) {
      this.lumaBuf = new Float32Array(n);
      this.binBuf = new Uint8Array(n);
      this.integral = new Float64Array((W + 1) * (H + 1));
    }
    const luma = linearLuma(img, this.lumaBuf);
    this.luma = luma;
    const bin = this.binBuf as Uint8Array;
    const white = this.whiteLevel(luma);
    if (!(white > 0.05)) return [];
    this.integrate(luma);
    // Binarization window radii, smallest first: a window about two cells wide keeps the anchors' one-cell dark band
    // dark under heavy blur; the wider window serves large codes whose cells exceed the small window.
    const minSide = Math.min(W, H);
    const radii = Array.from(new Set(BIN_WINDOW_DIVISORS.map((d) => Math.max(4, Math.round(minSide / d)))));
    let retryRadius = 0;
    for (const radius of radii) {
      this.binarize(luma, bin, radius, white);
      const result = this.scan(luma, bin, white);
      if (result.sets.length > 0) return result.sets;
      retryRadius ||= result.retryRadius;
    }
    // A missing corner forces a mid-only fit. Nearby payload cells can bias the local
    // mean enough to hide one mid or create a stronger impostor. Retry once at the
    // observed anchor scale, keeping the normal scan and all geometry checks intact.
    if (retryRadius && !radii.includes(retryRadius)) {
      const previous = this.midClusters;
      this.binarize(luma, bin, retryRadius, white);
      const result = this.scan(luma, bin, white);
      if (result.sets.length > 0) return result.sets;
      this.midClusters = previous; // Preserve the standard scan for the tag path.
    }
    return [];
  }

  private scan(luma: LumaPlane, bin: Uint8Array, white: number): { sets: CornerSet[]; retryRadius: number } {
    const W = luma.width;
    const H = luma.height;
    const maxUnit = Math.max(W, H) / 80;
    const clusters: Cluster[] = [];
    const midClusters: Cluster[] = [];
    const rowMatches: Match[] = [];
    const lineMatches: Match[] = [];
    let processed = 0;
    const ld = luma.data;
    for (let y = 0; y < H && processed < MAX_ROW_HITS; y++) {
      this.rowRuns.encode(bin, y * W, 1, W);
      rowMatches.length = 0;
      const rowOff = y * W;
      findMatches(this.rowRuns, (i) => ld[rowOff + i] as number, white, maxUnit, rowMatches);
      for (const m of rowMatches) {
        if (++processed > MAX_ROW_HITS) break;
        const cx = (m.a + m.b) / 2;
        const target = m.id === MID_ID ? midClusters : clusters;
        // Skip rows through an anchor that is already well established (saves the cross-checks).
        if (nearSaturated(target, m.id, cx, y + 0.5)) continue;
        const v = this.crossCheck(bin, ld, W, H, cx, y + 0.5, 0, 1, m.unit, m.id, white, maxUnit, lineMatches);
        if (!v) continue;
        const cy = y + 0.5 + v.offset;
        const h2 = this.crossCheck(bin, ld, W, H, cx, cy, 1, 0, m.unit, m.id, white, maxUnit, lineMatches);
        if (!h2) continue;
        const fx = cx + h2.offset;
        // Both diagonals through the center: along any line through the center of concentric squares the run
        // ratios hold, while glyph data almost never repeats the pattern in all four directions.
        const d1 = this.crossCheck(bin, ld, W, H, fx, cy, 1, 1, m.unit, m.id, white, maxUnit, lineMatches);
        if (!d1) continue;
        const d2 = this.crossCheck(bin, ld, W, H, fx, cy, 1, -1, m.unit, m.id, white, maxUnit, lineMatches);
        if (!d2) continue;
        addHit(target, m.id, fx, cy, (m.unit + v.unit + h2.unit) / 3);
      }
    }
    // Stash the mid clusters for the AprilTag path (Phase 4): a v3 frame has no finder corners, but its
    // mid-edge anchors are still found by this scan and attach to a tag-derived corner set.
    this.midClusters = midClusters.map((c) => ({ x: c.sx / c.w, y: c.sy / c.w, unit: c.su / c.w, w: c.w }));
    const sets = selectCornerSets(clusters, midClusters);
    if (sets.length || midClusters.length < 3) return { sets, retryRadius: 0 };
    // Require three distinct, well-supported corner IDs before spending a third scan.
    // Use the median cell size from their strongest matches to bound the local window.
    const strongest = new Map<AnchorId, Cluster>();
    for (const c of clusters) {
      if (c.w > (strongest.get(c.id)?.w ?? 2)) strongest.set(c.id, c);
    }
    if (strongest.size < 3) return { sets, retryRadius: 0 };
    const sizes = Array.from(strongest.values(), (c) => c.su / c.w).sort((a, b) => a - b);
    const unit = sizes[Math.floor(sizes.length / 2)] as number;
    return { sets, retryRadius: Math.max(4, Math.round(1.5 * unit)) };
  }

  /** Image white level: 99.5th percentile of luma (subsampled). */
  private whiteLevel(l: LumaPlane): number {
    const d = l.data;
    const hist = new Uint32Array(1024);
    let total = 0;
    for (let i = 0; i < d.length; i += 3) {
      const v = d[i] as number;
      const b = Math.min(1023, Math.max(0, Math.floor(v * 1023)));
      hist[b] = (hist[b] as number) + 1;
      total++;
    }
    let acc = 0;
    for (let b = 1023; b >= 0; b--) {
      acc += hist[b] as number;
      if (acc >= total * 0.005) return b / 1023;
    }
    return 1;
  }

  /** Summed-area table of the luma plane. */
  private integrate(l: LumaPlane): void {
    const W = l.width;
    const H = l.height;
    const d = l.data;
    const S = this.integral as Float64Array;
    const W1 = W + 1;
    for (let x = 0; x <= W; x++) S[x] = 0;
    for (let y = 1; y <= H; y++) {
      let row = 0;
      S[y * W1] = 0;
      for (let x = 1; x <= W; x++) {
        row += d[(y - 1) * W + x - 1] as number;
        S[y * W1 + x] = (S[(y - 1) * W1 + x] as number) + row;
      }
    }
  }

  /**
   * Binarizes luma against the local mean over a (2R+1)² window, with an absolute floor relative to the white level
   * (uniform dark areas stay dark) and a small bias below the mean (uniform light areas stay light under noise).
   */
  private binarize(l: LumaPlane, bin: Uint8Array, R: number, white: number): void {
    const W = l.width;
    const H = l.height;
    const d = l.data;
    const S = this.integral as Float64Array;
    const W1 = W + 1;
    const floor = 0.12 * white;
    const bias = 0.04 * white;
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - R);
      const y1 = Math.min(H, y + R + 1);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - R);
        const x1 = Math.min(W, x + R + 1);
        const sum = (S[y1 * W1 + x1] as number) - (S[y0 * W1 + x1] as number) - (S[y1 * W1 + x0] as number) + (S[y0 * W1 + x0] as number);
        const mean = sum / ((x1 - x0) * (y1 - y0));
        const v = d[y * W + x] as number;
        bin[y * W + x] = v > mean - bias && v > floor ? 1 : 0;
      }
    }
  }

  /**
   * Samples the binarized image along the line through (x, y) with direction (dx, dy) ∈ {(1,0), (0,1), (1,±1)},
   * one sample per step, and returns the offset (in steps from (x, y)) of the center of the matching pattern of the
   * same corner type whose interior contains (x, y). Along a diagonal, one step changes the Chebyshev distance
   * from an axis-aligned anchor's center by one pixel, so run lengths in steps compare directly with `unit`.
   */
  private crossCheck(
    bin: Uint8Array,
    luma: Float32Array,
    W: number,
    H: number,
    x: number,
    y: number,
    dx: number,
    dy: number,
    unit: number,
    id: AnchorId,
    white: number,
    maxUnit: number,
    matches: Match[],
  ): { offset: number; unit: number } | null {
    const span = Math.ceil(9 * unit);
    const len = 2 * span + 1;
    if (this.colBin.length < len) {
      this.colBin = new Uint8Array(len);
      this.colLuma = new Float32Array(len);
    }
    let first = -1;
    let count = 0;
    for (let i = 0; i < len; i++) {
      const t = i - span;
      const px = Math.floor(x + dx * t);
      const py = Math.floor(y + dy * t);
      if (px < 0 || py < 0 || px >= W || py >= H) {
        if (first >= 0) break;
        continue;
      }
      if (first < 0) first = i;
      const idx = py * W + px;
      this.colBin[count] = bin[idx] as number;
      this.colLuma[count] = luma[idx] as number;
      count++;
    }
    if (count < 8 || first < 0) return null;
    this.lineRuns.encode(this.colBin, 0, 1, count);
    matches.length = 0;
    const cl = this.colLuma;
    findMatches(this.lineRuns, (i) => cl[i] as number, white, maxUnit, matches);
    let best: Match | null = null;
    let bestD = Infinity;
    const rel = span - first + 0.5;
    for (const m of matches) {
      if (m.id !== id || rel < m.a || rel > m.b) continue;
      if (m.unit < unit / 1.8 || m.unit > unit * 1.8) continue;
      const d = Math.abs((m.a + m.b) / 2 - rel);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    if (!best || bestD > 1.5 * best.unit) return null;
    return { offset: (best.a + best.b) / 2 - rel, unit: best.unit };
  }
}

/** True when a cluster of this anchor near (x, y) already holds enough hits to be certain. */
function nearSaturated(clusters: Cluster[], id: AnchorId, x: number, y: number): boolean {
  for (const c of clusters) {
    if (c.id !== id || c.w < SATURATED_HITS) continue;
    const cu = c.su / c.w;
    const dx = c.sx / c.w - x;
    const dy = c.sy / c.w - y;
    if (dx * dx + dy * dy <= 4 * cu * cu) return true;
  }
  return false;
}

function addHit(clusters: Cluster[], id: AnchorId, x: number, y: number, u: number): void {
  for (const c of clusters) {
    if (c.id !== id) continue;
    const cu = c.su / c.w;
    const dx = c.sx / c.w - x;
    const dy = c.sy / c.w - y;
    if (dx * dx + dy * dy <= (2 * cu) * (2 * cu)) {
      c.sx += x;
      c.sy += y;
      c.su += u;
      c.w += 1;
      return;
    }
  }
  if (clusters.length < MAX_CLUSTERS) clusters.push({ id, sx: x, sy: y, su: u, w: 1 });
}

function cross(o: readonly [number, number], a: readonly [number, number], b: readonly [number, number]): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/**
 * Mid-edge lock anchors at the predicted edge midpoints of a corner set (top, right, bottom, left). A mid
 * cluster is attached only when its fitted unit agrees with the corner set's unit: a corner row misread as a
 * mid reports 1.67× the true unit, and a mid row misread as a corner reports 0.6× — both are rejected by the
 * 1.4× gate, while a true mid reports the true unit. Position alone cannot do this (see `findMatches`).
 *
 * The predicted positions come from projecting the true mid centers through the four-corner homography, not
 * from averaging adjacent corners: under perspective the image of an edge midpoint is not the midpoint of the
 * edge's image (off by 1–1.5 cells at the capture angles used here), which left the 2-cell attachment gate
 * marginal. Corner averaging is the fallback if the homography is degenerate.
 *
 * Exported for the AprilTag path (Phase 4): a tag-derived corner set attaches its mids the same way, from
 * the tag fit's corners.
 */
export function attachMids(points: readonly (readonly [number, number])[], unit: number, midClusters: readonly AnchorCluster[]): (readonly [number, number] | null)[] {
  const sides = [0, 1, 2, 3].map((i) => {
    const p = points[i] as [number, number];
    const q = points[(i + 1) % 4] as [number, number];
    return Math.hypot(q[0] - p[0], q[1] - p[1]);
  });
  const nEst = sides.reduce((s, v) => s + v, 0) / 4 / unit + ANCHOR_CELLS;
  const n = GRID_SIZES.slice().sort((a, b) => Math.abs(a - nEst) - Math.abs(b - nEst))[0] as number;
  const h = Math.abs(nEst - n) <= 4 ? homographyFrom4(anchorCenterPoints(n), points) : null;
  const predicted: [number, number][] = h
    ? midCenterPoints(n).map(([x, y]) => project(h, x, y))
    : [0, 1, 2, 3].map((e) => {
        const a = points[e] as [number, number];
        const b = points[(e + 1) % 4] as [number, number];
        return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as [number, number];
      });
  return predicted.map(([px, py]) => {
    let best: AnchorCluster | null = null;
    let bestD = Infinity;
    for (const c of midClusters) {
      if (c.w < 2) continue;
      const cu = c.unit;
      if (cu < unit / 1.4 || cu > unit * 1.4) continue;
      const d = Math.hypot(c.x - px, c.y - py);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    if (!best || bestD > 2 * unit) return null;
    return [best.x, best.y] as [number, number];
  });
}

function selectCornerSets(clusters: Cluster[], midClusters: Cluster[]): CornerSet[] {
  // `attachMids` takes the converted mid clusters (`AnchorCluster`); `midOnlySets` below takes the raw ones.
  const mids: AnchorCluster[] = midClusters.map((c) => ({ x: c.sx / c.w, y: c.sy / c.w, unit: c.su / c.w, w: c.w }));
  const per: Cluster[][] = [[], [], [], []];
  for (const c of clusters) if (c.w >= 2) (per[c.id] as Cluster[]).push(c);
  for (const p of per) p.sort((a, b) => b.w - a.w);
  const tops = per.map((p) => p.slice(0, 3));
  const minSide = (GRID_SIZES[0] as number) - ANCHOR_CELLS;
  const maxSide = (GRID_SIZES[GRID_SIZES.length - 1] as number) - ANCHOR_CELLS;
  const out: CornerSet[] = [];
  if (!tops.some((t) => t.length === 0)) {
    for (const a of tops[0] as Cluster[]) {
      for (const b of tops[1] as Cluster[]) {
        for (const c of tops[2] as Cluster[]) {
          for (const d of tops[3] as Cluster[]) {
            const cs = [a, b, c, d];
            const pts = cs.map((k) => [k.sx / k.w, k.sy / k.w] as [number, number]);
            const units = cs.map((k) => k.su / k.w);
            const umin = Math.min(...units);
            const umax = Math.max(...units);
            if (umax > 1.8 * umin) continue;
            const u = units.reduce((s, v) => s + v, 0) / 4;
            const sides = [0, 1, 2, 3].map((i) => {
              const p = pts[i] as [number, number];
              const q = pts[(i + 1) % 4] as [number, number];
              return Math.hypot(q[0] - p[0], q[1] - p[1]);
            });
            const mean = sides.reduce((s, v) => s + v, 0) / 4;
            if (sides.some((s) => s < 0.6 * mean || s > 1.6 * mean)) continue;
            if (mean / u < 0.6 * minSide || mean / u > 1.5 * maxSide) continue;
            const signs = [0, 1, 2, 3].map((i) => Math.sign(cross(pts[i] as [number, number], pts[(i + 1) % 4] as [number, number], pts[(i + 2) % 4] as [number, number])));
            if (signs.some((s) => s === 0 || s !== signs[0])) continue;
            out.push({ points: pts, unit: u, score: cs.reduce((s, k) => s + k.w, 0), mids: attachMids(pts, u, mids) });
          }
        }
      }
    }
  }
  if (out.length === 0) {
    // No complete corner set (a corner degraded or occluded): bound the frame from the four mid-edge lock
    // anchors alone. The mids are identical, so the rotation is unknown — all four rotations are returned and
    // the header CRC disambiguates them downstream.
    for (const set of midOnlySets(midClusters)) out.push(set);
  }
  // Rank squarest first, then by hit count (Phase 2 dual-code): a true code is a square up to perspective
  // foreshortening, while a phantom cross-set borrows corners from two codes — one side spans ~2 code widths
  // and another ~1, so its sides deviate ≥ ~0.4 from their mean. Score alone cannot separate them (a phantom
  // reuses the true corners' clusters, so it scores the same), and with the list capped at 4 the second true
  // code was crowded out by phantoms. The receiver's CRC-continue still rejects any phantom that survives.
  out.sort((x, y) => sideDeviation(x.points) - sideDeviation(y.points) || y.score - x.score);
  return out.slice(0, 4);
}

/** Largest relative deviation of a corner set's four sides from their mean (0 for a perfect square). */
function sideDeviation(points: readonly (readonly [number, number])[]): number {
  const sides = [0, 1, 2, 3].map((i) => {
    const p = points[i] as [number, number];
    const q = points[(i + 1) % 4] as [number, number];
    return Math.hypot(q[0] - p[0], q[1] - p[1]);
  });
  const mean = sides.reduce((s, v) => s + v, 0) / 4;
  return mean > 0 ? Math.max(...sides.map((s) => Math.abs(s - mean) / mean)) : Infinity;
}

/**
 * Corner sets derived from the four mid-edge lock anchors (ADR-0025). The mids sit at (N/2, 5), (N−5, N/2),
 * (N/2, N−5), (5, N/2), so opposite mids are (N−10)·u apart and adjacent mids form a square of side
 * (N−10)·u/√2. Corners are the square's vertices scaled out to the (N−8)·u anchor spacing.
 *
 * Mid clusters are tried in unit groups first: corner rows misread as mids form clusters at the corner
 * positions with fitted unit 1.67× the true unit, and those fail the grid-size snap below (a corner square
 * snaps to no valid N at that unit), while the true-mid group snaps exactly. Without grouping, a misfit
 * cluster could displace a true mid from the top four and the square check would fail on the mixed set.
 */
function midOnlySets(midClusters: Cluster[]): CornerSet[] {
  const clusters = midClusters.filter((c) => c.w >= 2).sort((a, b) => a.su / a.w - b.su / b.w);
  const groups: Cluster[][] = [];
  for (const c of clusters) {
    const u = c.su / c.w;
    const g = groups[groups.length - 1];
    const gu = g ? (g[0] as Cluster).su / (g[0] as Cluster).w : 0;
    if (g && u < gu * 1.25) g.push(c);
    else groups.push([c]);
  }
  for (const g of groups) {
    const sets = midOnlySetsForGroup(g);
    if (sets.length > 0) return sets;
  }
  return [];
}

function midOnlySetsForGroup(midClusters: Cluster[]): CornerSet[] {
  const mids = midClusters
    .sort((a, b) => b.w - a.w)
    .slice(0, 4);
  if (mids.length < 4) return [];
  const pts = mids.map((c) => [c.sx / c.w, c.sy / c.w] as [number, number]);
  const units = mids.map((c) => c.su / c.w);
  const umin = Math.min(...units);
  const umax = Math.max(...units);
  if (umax > 1.8 * umin) return [];
  const u = units.reduce((s, v) => s + v, 0) / 4;
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
  const cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  // Distances from the centroid must agree (a square), and the cyclic order must be a square.
  const dc = pts.map((p) => Math.hypot(p[0] - cx, p[1] - cy));
  const dMean = dc.reduce((s, v) => s + v, 0) / 4;
  if (dc.some((d) => Math.abs(d - dMean) > 0.15 * dMean)) return [];
  const order = pts
    .map((p, i) => ({ p, i, a: Math.atan2(p[1] - cy, p[0] - cx) }))
    .sort((x, y) => x.a - y.a)
    .map((o) => o.i);
  const cyc = order.map((i) => pts[i] as [number, number]);
  const sides = [0, 1, 2, 3].map((i) => Math.hypot((cyc[(i + 1) % 4] as [number, number])[0] - (cyc[i] as [number, number])[0], (cyc[(i + 1) % 4] as [number, number])[1] - (cyc[i] as [number, number])[1]));
  const sMean = sides.reduce((s, v) => s + v, 0) / 4;
  if (sides.some((s) => Math.abs(s - sMean) > 0.15 * sMean)) return [];
  // Opposite mids are (N−10)·u apart; the mean of the two diagonals is robust to mild perspective, which
  // stretches one diagonal and shrinks the other. Snap N to a known grid size.
  const diag = (i: number, j: number): number => Math.hypot((cyc[j] as [number, number])[0] - (cyc[i] as [number, number])[0], (cyc[j] as [number, number])[1] - (cyc[i] as [number, number])[1]);
  const opp = (diag(0, 2) + diag(1, 3)) / 2;
  const nEst = opp / u + 10;
  const n = GRID_SIZES.slice().sort((a, b) => Math.abs(a - nEst) - Math.abs(b - nEst))[0] as number;
  if (Math.abs(nEst - n) > 2) return [];
  const score = mids.reduce((s, c) => s + c.w, 0);
  const out: CornerSet[] = [];
  for (let r = 0; r < 4; r++) {
    const top = cyc[r] as [number, number];
    const right = cyc[(r + 1) % 4] as [number, number];
    const bottom = cyc[(r + 2) % 4] as [number, number];
    const left = cyc[(r + 3) % 4] as [number, number];
    // Half-vectors from the centroid to the right/bottom mids, scaled from the (N−10)·u mid spacing to the
    // (N−8)·u corner-anchor spacing.
    const k = (n - 8) / (n - 10);
    const dx: [number, number] = [((right[0] - left[0]) / 2) * k, ((right[1] - left[1]) / 2) * k];
    const dy: [number, number] = [((bottom[0] - top[0]) / 2) * k, ((bottom[1] - top[1]) / 2) * k];
    const corners: [number, number][] = [
      [cx - dx[0] - dy[0], cy - dx[1] - dy[1]],
      [cx + dx[0] - dy[0], cy + dx[1] - dy[1]],
      [cx + dx[0] + dy[0], cy + dx[1] + dy[1]],
      [cx - dx[0] + dy[0], cy - dx[1] + dy[1]],
    ];
    out.push({ points: corners, unit: u, score, mids: [top, right, bottom, left] });
  }
  return out;
}

/** Grid sizes to try for a corner set, most plausible first. */
export function gridSizesFor(set: CornerSet): number[] {
  const p = set.points;
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = p[i] as readonly [number, number];
    const b = p[(i + 1) % 4] as readonly [number, number];
    sum += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const cells = sum / 4 / set.unit + ANCHOR_CELLS;
  return GRID_SIZES.slice().sort((a, b) => Math.abs(a - cells) - Math.abs(b - cells));
}

/** Anchor centers in grid units for an N-cell grid (TL, TR, BR, BL). */
export function anchorCenterPoints(n: number): [number, number][] {
  const h = ANCHOR_CELLS / 2;
  return [
    [h, h],
    [n - h, h],
    [n - h, n - h],
    [h, n - h],
  ];
}

/**
 * Homography for an N-cell grid from a corner set, refined on the anchors' band edges. Null if degenerate.
 * On v2 frames the fit uses the four corners plus every attached mid-edge lock anchor (least squares over
 * eight points), so each edge's position is measured directly; on v1 frames, or when no mid was found, it is
 * the four-corner fit as before. Mid anchors are ignored for v1 grid sizes (a spurious mid match must never
 * bend a v1 or patch-modem frame). On v3 (AprilTag) frames the mids are used the same way, but the
 * band-edge refinement is skipped: a tag's border is not the concentric-anchor band pattern that
 * `refineAnchors` looks for, and the tag fit's own corners are already the refined seed.
 * `version` defaults to the set's detected version, else the size-implied one.
 */
export function gridHomography(set: CornerSet, n: number, luma: LumaPlane, version?: 1 | 2 | 3): Homography | null {
  const v = version ?? set.version ?? gridVersionForSize(n) ?? 2;
  const centers = anchorCenterPoints(n);
  const useMids = v >= 2 && set.mids.some((m) => m !== null);
  const fit = (cornerPts: readonly (readonly [number, number])[]): Homography | null => {
    if (!useMids) return homographyFrom4(centers, cornerPts);
    const src: (readonly [number, number])[] = [...centers];
    const dst: (readonly [number, number])[] = [...cornerPts];
    const mids = midCenterPoints(n);
    set.mids.forEach((m, i) => {
      if (m) {
        src.push(mids[i] as [number, number]);
        dst.push(m as [number, number]);
      }
    });
    return homographyFromPoints(src, dst);
  };
  let h = fit(set.points);
  if (!h) return null;
  if (v === 3) return h;
  for (let iter = 0; iter < 2; iter++) {
    const refined = refineAnchors(h, n, luma);
    if (!refined) break;
    const h2 = fit(refined);
    if (!h2) break;
    h = h2;
  }
  return h;
}

/**
 * RMS reprojection error (px) of the detected anchor centers through a fitted homography: the four corners
 * plus every attached mid-edge anchor on v2 frames (mirrors `gridHomography`'s point set, so a v2 frame's
 * value is the eight-point fit residual). Measured against the *detected* centers, not the sub-cell-refined
 * ones the fit passes through — so it also carries the anchor-refinement displacement, and a v1 frame (exact
 * four-point fit) reads small-but-nonzero rather than zero. Null when there are no points to check.
 */
export function homographyCornerError(set: CornerSet, n: number, h: Homography, version?: 1 | 2 | 3): number | null {
  const v = version ?? set.version ?? gridVersionForSize(n) ?? 2;
  const src: [number, number][] = [...anchorCenterPoints(n)];
  const dst: (readonly [number, number])[] = [...set.points];
  if (v >= 2) {
    const mids = midCenterPoints(n);
    set.mids.forEach((m, i) => {
      if (m) {
        src.push(mids[i] as [number, number]);
        dst.push(m);
      }
    });
  }
  if (src.length === 0) return null;
  let se = 0;
  for (let i = 0; i < src.length; i++) {
    const [u, v] = project(h, (src[i] as [number, number])[0], (src[i] as [number, number])[1]);
    const d = dst[i] as readonly [number, number];
    se += (u - d[0]) ** 2 + (v - d[1]) ** 2;
  }
  return Math.sqrt(se / src.length);
}

function meanLuma(h: Homography, luma: LumaPlane, cx: number, cy: number, r: number): number {
  let acc = 0;
  let cnt = 0;
  for (let dy = -r; dy <= r + 1e-9; dy += r / 2) {
    for (let dx = -r; dx <= r + 1e-9; dx += r / 2) {
      const [u, v] = project(h, cx + dx, cy + dy);
      const s = sampleLuma(luma, u, v);
      if (Number.isFinite(s)) {
        acc += s;
        cnt++;
      }
    }
  }
  return cnt ? acc / cnt : NaN;
}

function refineAnchors(h: Homography, n: number, luma: LumaPlane): [number, number][] | null {
  const centers = anchorCenterPoints(n);
  const tl = centers[0] as [number, number];
  const bl = centers[3] as [number, number];
  const white = meanLuma(h, luma, tl[0], tl[1], 0.6);
  const dark = meanLuma(h, luma, bl[0], bl[1], 1.2);
  if (!(white > dark + 0.05)) return null;
  const minStep = 0.1 * (white - dark);
  const out: [number, number][] = [];
  for (const [cx, cy] of centers) {
    const dx = axisShift(h, luma, cx, cy, 0, minStep);
    const dy = axisShift(h, luma, cx, cy, 1, minStep);
    out.push(project(h, cx + (dx ?? 0), cy + (dy ?? 0)));
  }
  if (out.some(([u, v]) => !Number.isFinite(u) || !Number.isFinite(v))) return null;
  return out;
}

const PROFILE_STEP = 0.05;
const PROFILE_FROM = 2.3;
const PROFILE_SAMPLES = 29; // 2.3 … 3.7 cells

/**
 * Center correction (grid units) along one axis. On every line through an anchor within ±1.5 cells of its center,
 * band 1 (dark) meets band 0 (light) exactly 3 cells from the center on both sides.
 */
function axisShift(h: Homography, luma: LumaPlane, cx: number, cy: number, axis: 0 | 1, minStep: number): number | null {
  const shifts: number[] = [];
  for (const o of [-1.5, -0.5, 0.5, 1.5]) {
    const plus = risingEdge(h, luma, cx, cy, axis, o, 1, minStep);
    const minus = risingEdge(h, luma, cx, cy, axis, o, -1, minStep);
    if (plus !== null && minus !== null) shifts.push((plus - minus) / 2);
  }
  if (shifts.length === 0) return null;
  shifts.sort((a, b) => a - b);
  const mid = shifts.length >> 1;
  const med = shifts.length % 2 ? (shifts[mid] as number) : ((shifts[mid - 1] as number) + (shifts[mid] as number)) / 2;
  return Math.abs(med) <= 0.6 ? med : null;
}

/** Distance from the center (cells) of the steepest outward rising edge in 2.3…3.7 cells; sub-sample accurate. */
function risingEdge(h: Homography, luma: LumaPlane, cx: number, cy: number, axis: 0 | 1, o: number, dir: 1 | -1, minStep: number): number | null {
  const prof = new Float64Array(PROFILE_SAMPLES);
  for (let i = 0; i < PROFILE_SAMPLES; i++) {
    const t = PROFILE_FROM + i * PROFILE_STEP;
    const x = axis === 0 ? cx + dir * t : cx + o;
    const y = axis === 0 ? cy + o : cy + dir * t;
    const [u, v] = project(h, x, y);
    const s = sampleLuma(luma, u, v);
    if (!Number.isFinite(s)) return null;
    prof[i] = s;
  }
  let best = -1;
  let bestG = -Infinity;
  for (let i = 1; i < PROFILE_SAMPLES - 1; i++) {
    const g = (prof[i + 1] as number) - (prof[i - 1] as number);
    if (g > bestG) {
      bestG = g;
      best = i;
    }
  }
  if (best < 2 || best > PROFILE_SAMPLES - 3 || bestG < minStep) return null;
  const gm = (prof[best] as number) - (prof[best - 2] as number);
  const gp = (prof[best + 2] as number) - (prof[best] as number);
  const den = gm - 2 * bestG + gp;
  const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (gm - gp)) / den)) : 0;
  return PROFILE_FROM + (best + frac) * PROFILE_STEP;
}

/** Mean anchor-to-anchor distance divided by its length in cells: sensor pixels per grid cell. */
export function pixelsPerCell(h: Homography, n: number): number {
  const c = anchorCenterPoints(n).map(([x, y]) => project(h, x, y));
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i] as [number, number];
    const b = c[(i + 1) % 4] as [number, number];
    sum += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return sum / 4 / (n - ANCHOR_CELLS);
}
