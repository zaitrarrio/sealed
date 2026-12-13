/**
 * AprilTag 3 `tag36h11` pose acquisition (Phase 4 experiment, default off) — port of
 * sealed-tauri's `crates/sealed-core/src/apriltag.rs` (ADR-0027 there).
 *
 * The stock finder path scans rows for 1:1:3:1:1 runs of four identical 7x7 finders. It has no identity: two
 * codes side by side make quads that borrow corners from both, and the ranking that rejects them is
 * squareness — which a tilted true quad also fails. AprilTag replaces identity-free finders with *identified*
 * tags: each corner carries a 36-bit codeword (Hamming distance 11), so a quad's four tags name the code they
 * belong to and two codes in one capture group into two separate poses with no squareness ranking at all.
 *
 * Codewords and the bit layout live in the leaf module `tag36h11.ts` (no imports, so `layout.ts` can
 * paint tags without a module cycle) and are re-exported from here. Only the eight IDs this port uses
 * are embedded: 0-3 for code A, 10-13 for code B. A real AprilTag detector (the vendored arenaxr WASM
 * build, or `pupil-apriltags`) decodes the rendered tags with the same IDs.
 *
 * Detection here is a deliberately small contour detector, not the full AprilTag gradient-clustering
 * pipeline: connected dark components -> convex hull -> four diagonal extremes -> per-edge line fit (beacon
 * cells touching two tag corners are excluded by fitting only the middle 60% of each edge) -> sample the 6x6
 * data cells -> Hamming match in all four rotations. The fitted quad is only a *seed*: the lock is built and
 * gated exactly like a finder lock (header RS + CRC and at least one codeword RS decode in `receiver.ts`),
 * so a biased quad cannot produce a bad lock, only a missed one.
 *
 * Sealed-native acquisition (`detectTagsSeeded`): the contour detector CANNOT isolate tags on sealed's
 * renders, because sealed's field is dark — the background is #0B0908 near-black and every glyph is a
 * coloured shape on it, so the strict-dark mask percolates into one frame-spanning component (tauri's
 * premise, "black is ~25% of cells, below the percolation threshold", holds only because tauri renders
 * black-on-white). The receiver therefore seeds tag sampling from the finder detector, which does find
 * v3 corner sets: for each finder set, the grid homography samples the four 8x8 corner zones and the
 * 36-bit Hamming match identifies each tag (and canonicalizes the set's rotation — v3 finder sets arrive
 * in all four rotations). The contour detector remains the fallback for frames where the finder finds
 * nothing, and is the path the synthetic isolated-tag tests exercise.
 *
 * Seeding homography: the fit is built from the four MID anchors, not the corner centres, when all four
 * mids are attached. The finder-estimated tag centres are biased by up to ~2.7 cells — the tag's
 * asymmetric dark/light pattern pulls the 1:1:3:1:1 run-scan centre — while the symmetric mid anchors
 * are unbiased: under the channel (seed 777, blur 0.35) the corners+mids fit samples all four zones at
 * Hamming 10-13, the mids-only fit at 0/0/1/2 (probe10, 2026-12-10). The corners+mids fit is the
 * fallback when a mid is missing.
 *
 * Luma convention: sealed's `LumaPlane` is linear-light (0..1), tauri's `Gray` is u8 sRGB luma. The two
 * thresholds below are the linear equivalents of tauri's: strict dark < 96/255 sRGB ≈ 0.12 linear, cell
 * dark < 128/255 sRGB ≈ 0.22 linear. `gradient_refine_quad` is deliberately NOT ported: tauri measured it
 * harmful overall (clean 3.42 -> 3.57 px mean, tilt 3.6 1.15 -> 2.81) and never wired it into `detect_tags`.
 */
import { homographyFrom4, homographyFromPoints, project, type Homography } from "./homography";
import { sampleLuma, type AnchorCluster, type CornerSet, type LumaPlane } from "./detect";
import { attachMids } from "./detect";
import { midCenterPoints } from "./layout";
import { fitTagPose } from "./tracking";
import { APRILTAG_CODEC_VERSION } from "./header";
import {
  ALL_IDS,
  BIT_X,
  BIT_Y,
  CODEWORDS,
  CODE_A_IDS,
  CODE_B_IDS,
  MAX_HAMMING,
  TAG_SIZE,
  codeForId,
  codewordFor,
  cornerForId,
  tagDark,
  tagIdFor,
} from "./tag36h11";

export {
  ALL_IDS,
  BIT_X,
  BIT_Y,
  CODEWORDS,
  CODE_A_IDS,
  CODE_B_IDS,
  MAX_HAMMING,
  TAG_SIZE,
  codeForId,
  codewordFor,
  cornerForId,
  tagDark,
  tagIdFor,
};

/** Strict-dark threshold on linear luma (tauri: u8 luma < 96). */
export const STRICT_DARK_LINEAR = 0.12;
/** Cell-dark threshold on linear luma (tauri: u8 luma < 128). */
export const CELL_DARK_LINEAR = 0.22;

export type Pt = readonly [number, number];

/** Pixel ROI `(x0, y0, x1, y1)` for re-detection around a predicted pose. */
export type Roi = readonly [number, number, number, number];

/** AprilTag corner origins for an N-cell grid, as [row, col] (same order TL, TR, BR, BL as the finders). */
export function tagOrigins(n: number): readonly (readonly [number, number])[] {
  const e = n - TAG_SIZE;
  return [
    [0, 0],
    [0, e],
    [e, e],
    [e, 0],
  ];
}

/** Centre of each AprilTag in module coordinates `(x, y)`, same order as `tagOrigins`. */
export function tagCenters(n: number): readonly (readonly [number, number])[] {
  const c = TAG_SIZE / 2;
  const b = n - c;
  return [
    [c, c],
    [b, c],
    [b, b],
    [c, b],
  ];
}

/** One detected tag. */
export interface TagDetection {
  id: number;
  code: 0 | 1;
  /** Image corners in cyclic (clockwise) order. Which tag-local corner each one is follows from `rotation`: image corner `k` is the tag-local corner `(k + 4 - rotation) % 4` in TL, TR, BR, BL order. */
  corners: readonly (readonly [number, number])[];
  rotation: number;
  hamming: number;
  centre: readonly [number, number];
}

/**
 * Build a detection from an external gradient detector's corners (tauri ADR-0027). The external detector
 * returns corners in a fixed tag-local order — module corners `[BL, BR, TR, TL]` — regardless of the tag's
 * in-plane rotation. `rotation` is therefore always 0 for an external detection: the corners already carry
 * the rotation. `null` for IDs outside our two codes.
 */
export function tagFromExternal(id: number, cornersArenaxr: readonly (readonly [number, number])[]): TagDetection | null {
  const code = codeForId(id);
  if (code === null) return null;
  const corners = [cornersArenaxr[3], cornersArenaxr[2], cornersArenaxr[1], cornersArenaxr[0]] as readonly (readonly [number, number])[];
  const centre: readonly [number, number] = [
    corners.reduce((s, c) => s + c[0], 0) / 4,
    corners.reduce((s, c) => s + c[1], 0) / 4,
  ];
  return { id, code, corners, rotation: 0, hamming: 0, centre };
}

/**
 * Module-space corners of this tag: `tagOrigin` is the tag's top-left module as (row, col) from
 * `tagOrigins`.
 */
export function tagModuleCorners(t: TagDetection, tagOrigin: readonly [number, number]): readonly (readonly [number, number])[] {
  const [ox, oy] = [tagOrigin[1], tagOrigin[0]];
  const s = TAG_SIZE;
  const local: (readonly [number, number])[] = [
    [ox, oy],
    [ox + s, oy],
    [ox + s, oy + s],
    [ox, oy + s],
  ];
  return [0, 1, 2, 3].map((k) => local[(k + 4 - t.rotation) % 4] as readonly [number, number]);
}

/** Module-space centre of this tag. */
export function tagModuleCentre(tagOrigin: readonly [number, number]): readonly [number, number] {
  return [tagOrigin[1] + TAG_SIZE / 2, tagOrigin[0] + TAG_SIZE / 2];
}

function hamming(a: bigint, b: bigint): number {
  let x = a ^ b;
  let n = 0;
  while (x !== 0n) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Build the 36-bit code from a sampled 6x6 light grid, in the bit order of `BIT_X`/`BIT_Y`. */
function rcodeFromGrid(grid: readonly (readonly boolean[])[]): bigint {
  let rcode = 0n;
  for (let i = 0; i < 36; i++) {
    rcode = (rcode << 1n) | BigInt((grid[(BIT_Y[i] as number) - 1] as readonly boolean[])[(BIT_X[i] as number) - 1] ? 1 : 0);
  }
  return rcode;
}

/** Rotate a 6x6 grid 90 degrees clockwise. */
function rotateGrid(grid: readonly (readonly boolean[])[]): boolean[][] {
  const out: boolean[][] = Array.from({ length: 6 }, () => new Array<boolean>(6).fill(false));
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      (out[c] as boolean[])[5 - r] = (grid[r] as readonly boolean[])[c] as boolean;
    }
  }
  return out;
}

/** Best (id, hamming, rotations-applied) match for a sampled grid, or null when nothing is within `MAX_HAMMING`. */
function matchGrid(grid: readonly (readonly boolean[])[]): { id: number; hamming: number; rotation: number } | null {
  let g: readonly (readonly boolean[])[] = grid;
  let best: { id: number; hamming: number; rotation: number } | null = null;
  for (let rot = 0; rot < 4; rot++) {
    const code = rcodeFromGrid(g);
    for (let k = 0; k < ALL_IDS.length; k++) {
      const d = hamming(code, CODEWORDS[k] as bigint);
      if (d <= MAX_HAMMING && (best === null || d < best.hamming)) {
        best = { id: ALL_IDS[k] as number, hamming: d, rotation: rot };
      }
    }
    g = rotateGrid(g);
  }
  return best;
}

/** Monotone-chain convex hull (CCW, no duplicate last point). */
function convexHull(pts: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const dedup: [number, number][] = [];
  for (const p of sorted) {
    const last = dedup[dedup.length - 1];
    if (!last || Math.abs(last[0] - p[0]) >= 1e-9 || Math.abs(last[1] - p[1]) >= 1e-9) dedup.push([p[0], p[1]]);
  }
  if (dedup.length < 3) return dedup;
  const cross = (o: readonly [number, number], a: readonly [number, number], b: readonly [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of dedup) {
    while (lower.length >= 2 && cross(lower[lower.length - 2] as [number, number], lower[lower.length - 1] as [number, number], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = dedup.length - 1; i >= 0; i--) {
    const p = dedup[i] as [number, number];
    while (upper.length >= 2 && cross(upper[upper.length - 2] as [number, number], upper[upper.length - 1] as [number, number], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function signedArea(p: readonly (readonly [number, number])[]): number {
  const n = p.length;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const a = p[i] as readonly [number, number];
    const b = p[(i + 1) % n] as readonly [number, number];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

/**
 * Order four points cyclically (clockwise as seen on screen) around their centroid. In image coordinates
 * (y down) a clockwise-on-screen order has *positive* shoelace area — reversing on the wrong sign mirrors
 * the sampled tag and no rotation can un-flip it.
 */
function cyclicOrder(p: readonly (readonly [number, number])[]): [number, number][] {
  const cx = p.reduce((s, q) => s + q[0], 0) / 4;
  const cy = p.reduce((s, q) => s + q[1], 0) / 4;
  const out = [...p].map(([x, y]) => [x, y] as [number, number]);
  out.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  if (signedArea(out) < 0) out.reverse();
  return out;
}

/** Total-least-squares line through points: (centroid, unit direction). */
function fitLine(pts: readonly (readonly [number, number])[]): { c: readonly [number, number]; d: readonly [number, number] } | null {
  if (pts.length < 3) return null;
  const n = pts.length;
  const cx = pts.reduce((s, p) => s + p[0], 0) / n;
  const cy = pts.reduce((s, p) => s + p[1], 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of pts) {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { c: [cx, cy], d: [Math.cos(theta), Math.sin(theta)] };
}

function lineIntersect(
  a: { c: readonly [number, number]; d: readonly [number, number] },
  b: { c: readonly [number, number]; d: readonly [number, number] },
): [number, number] | null {
  const [ax, ay] = a.c;
  const [adx, ady] = a.d;
  const [bx, by] = b.c;
  const [bdx, bdy] = b.d;
  const det = adx * -bdy - -bdx * ady;
  if (Math.abs(det) < 1e-9) return null;
  const rhsx = bx - ax;
  const rhsy = by - ay;
  const t = (rhsx * -bdy - -bdx * rhsy) / det;
  return [ax + t * adx, ay + t * ady];
}

/**
 * Refine a quad by fitting a line to the middle 60% of each edge's boundary points and intersecting the
 * lines. Beacon cells touching a tag's corners fall in the excluded 20% at each end, so they cannot pull the
 * fit. Each edge is fitted twice: after the first fit, points farther than 1.5 px from the line are dropped
 * (a black data cell attached to the middle of an edge bulges the boundary outward by ~a module) and the
 * line is re-fitted from the survivors.
 */
function refineQuad(boundary: readonly (readonly [number, number])[], quad: readonly (readonly [number, number])[]): [number, number][] | null {
  const lines: { c: readonly [number, number]; d: readonly [number, number] }[] = [];
  for (let e = 0; e < 4; e++) {
    const a = quad[e] as readonly [number, number];
    const b = quad[(e + 1) % 4] as readonly [number, number];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const len2 = ex * ex + ey * ey;
    if (len2 < 1) return null;
    const near: [number, number][] = [];
    for (const p of boundary) {
      const t = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / len2;
      if (t < 0.2 || t >= 0.8) continue;
      const px = a[0] + t * ex;
      const py = a[1] + t * ey;
      if (Math.hypot(p[0] - px, p[1] - py) < 3) near.push([p[0], p[1]]);
    }
    const first = fitLine(near);
    if (!first) return null;
    const trimmed = near.filter((p) => {
      const vx = p[0] - first.c[0];
      const vy = p[1] - first.c[1];
      const along = vx * first.d[0] + vy * first.d[1];
      const px = first.c[0] + along * first.d[0];
      const py = first.c[1] + along * first.d[1];
      return Math.hypot(p[0] - px, p[1] - py) < 1.5;
    });
    lines.push(trimmed.length >= 3 ? (fitLine(trimmed) ?? first) : first);
  }
  const out: [number, number][] = [];
  for (let i = 0; i < 4; i++) {
    const p = lineIntersect(lines[(i + 3) % 4] as { c: readonly [number, number]; d: readonly [number, number] }, lines[i] as { c: readonly [number, number]; d: readonly [number, number] });
    if (!p) return null;
    out.push(p);
  }
  // A refined corner must stay near the seed corner (a line fit that ran away is worse than the seed).
  for (let i = 0; i < 4; i++) {
    if (Math.hypot((out[i] as [number, number])[0] - (quad[i] as readonly [number, number])[0], (out[i] as [number, number])[1] - (quad[i] as readonly [number, number])[1]) > 8) {
      return quad.map(([x, y]) => [x, y] as [number, number]);
    }
  }
  return out;
}

/**
 * Sample one data cell (tag coords `x`, `y` in 1..=6) from the *linear luma* image under homography `h`
 * (tag coords -> pixels): majority of 5 samples, dark when luma < CELL_DARK_LINEAR. Tag cells are rendered
 * pure black / pure white, so a cell centre in luma is ~0 or ~1 even after PSF blur — far more robust than
 * sampling the binary mask, whose boundary is exactly where a ~1 px quad error flips bits.
 */
function sampleCell(luma: LumaPlane, h: Homography, x: number, y: number): boolean | null {
  const OFFS: readonly (readonly [number, number])[] = [
    [0, 0],
    [0.25, 0],
    [-0.25, 0],
    [0, 0.25],
    [0, -0.25],
  ];
  let dark = 0;
  let n = 0;
  for (const [ox, oy] of OFFS) {
    const [px, py] = project(h, x + ox, y + oy);
    const v = sampleLuma(luma, px, py);
    if (Number.isFinite(v)) {
      dark += v < CELL_DARK_LINEAR ? 1 : 0;
      n++;
    }
  }
  if (n === 0) return null;
  return dark * 2 < n; // light when the majority of samples are not dark
}

/** Decode one quad: sample the 6x6 data cells and Hamming-match. */
function decodeQuad(luma: LumaPlane, quad: readonly (readonly [number, number])[]): { id: number; hamming: number; rotation: number } | null {
  const src: (readonly [number, number])[] = [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ];
  const h = homographyFromPoints(src, quad);
  if (!h) return null;
  const grid: boolean[][] = Array.from({ length: 6 }, () => new Array<boolean>(6).fill(false));
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      const v = sampleCell(luma, h, c + 1.5, r + 1.5);
      if (v === null) return null;
      (grid[r] as boolean[])[c] = v;
    }
  }
  return matchGrid(grid);
}

/**
 * Sealed-native tag acquisition: sample the four tag zones of a grid through an existing homography
 * (module -> pixel, e.g. from `gridHomography` on a finder corner set) instead of searching the frame
 * blind. Each zone's 6x6 data cells are sampled through `h` in the homography's frame order and
 * Hamming-matched, so the returned detections carry the same `rotation` convention as the contour path
 * (image corner `k` is the tag-local corner `(k + 4 - rotation) % 4`) and `cornerSetsFromTags` consumes
 * them unchanged. A zone that does not match any of our eight IDs within `MAX_HAMMING` is skipped, so a
 * v2 frame (plain anchor corners) yields no detections and a rotated finder set is canonicalized by the
 * tag IDs themselves (ID 0/10 is TL, 1/11 TR, 2/12 BR, 3/13 BL).
 */
/**
 * Seeded tag sampling: sample the four 8x8 corner zones through the finder set's geometry and
 * Hamming-match each zone's 6x6 data cells against the eight codewords. The seeding homography is
 * built from the set's four mid anchors when all are attached (see the module header: the
 * finder-estimated tag centres are biased, the mids are not); `hFallback` (the corners+mids fit)
 * is used when a mid is missing. Returns one detection per zone that matches within MAX_HAMMING.
 */
export function detectTagsSeeded(
  luma: LumaPlane,
  set: CornerSet,
  n: number,
  hFallback: Homography | null,
): TagDetection[] {
  let h: Homography | null = null;
  if (set.mids.every((m) => m !== null)) {
    h = homographyFrom4(midCenterPoints(n), set.mids as [number, number][]);
  }
  if (!h) h = hFallback;
  if (!h) return [];
  const out: TagDetection[] = [];
  const origins = tagOrigins(n);
  for (let z = 0; z < 4; z++) {
    const [or, oc] = origins[z] as readonly [number, number];
    const grid: boolean[][] = Array.from({ length: 6 }, () => new Array<boolean>(6).fill(false));
    let ok = true;
    for (let r = 0; r < 6 && ok; r++) {
      for (let c = 0; c < 6; c++) {
        const v = sampleCell(luma, h, oc + c + 1.5, or + r + 1.5);
        if (v === null) {
          ok = false;
          break;
        }
        (grid[r] as boolean[])[c] = v;
      }
    }
    if (!ok) continue;
    const dec = matchGrid(grid);
    if (!dec) continue;
    const code = codeForId(dec.id);
    if (code === null) continue;
    const zoneCorners: readonly (readonly [number, number])[] = [
      [oc, or],
      [oc + TAG_SIZE, or],
      [oc + TAG_SIZE, or + TAG_SIZE],
      [oc, or + TAG_SIZE],
    ];
    const corners = zoneCorners.map(([x, y]) => project(h, x, y));
    if (corners.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) continue;
    const centre = project(h, oc + TAG_SIZE / 2, or + TAG_SIZE / 2);
    if (!Number.isFinite(centre[0]) || !Number.isFinite(centre[1])) continue;
    out.push({ id: dec.id, code, corners, rotation: dec.rotation, hamming: dec.hamming, centre });
  }
  return out;
}

interface Comp {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  count: number;
  boundary: [number, number][];
  tooBig: boolean;
}

/** Strict dark mask: only near-black pixels (linear luma < STRICT_DARK_LINEAR), 1 = dark. */
export function strictDarkMask(luma: LumaPlane): Uint8Array {
  const out = new Uint8Array(luma.width * luma.height);
  const d = luma.data;
  for (let i = 0; i < d.length; i++) out[i] = (d[i] as number) < STRICT_DARK_LINEAR ? 1 : 0;
  return out;
}

/** 3x3 dilation of a binary mask: restores tag borders thinned by blur. */
export function dilateMask(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h) v |= mask[ny * w + nx] as number;
        }
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

function darkComponents(mask: Uint8Array, w: number, h: number, maxSide: number): Comp[] {
  const seen = new Uint8Array(w * h);
  const out: Comp[] = [];
  for (let start = 0; start < w * h; start++) {
    if (mask[start] === 0 || seen[start]) continue;
    // BFS one 4-connected dark component.
    const stack = [start];
    seen[start] = 1;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let count = 0;
    const boundary: [number, number][] = [];
    let tooBig = false;
    while (stack.length > 0) {
      const px = stack.pop() as number;
      const x = px % w;
      const y = Math.floor(px / w);
      count++;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      if (x1 - x0 + 1 > maxSide || y1 - y0 + 1 > maxSide) tooBig = true;
      let isBoundary = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) {
          isBoundary = true;
          continue;
        }
        const n = ny * w + nx;
        if (mask[n] === 0) {
          isBoundary = true;
        } else if (!seen[n]) {
          seen[n] = 1;
          stack.push(n);
        }
      }
      if (isBoundary && !tooBig) boundary.push([x + 0.5, y + 0.5]);
      if (count > 200_000) tooBig = true;
    }
    out.push({ x0, y0, x1, y1, count, boundary, tooBig });
  }
  return out;
}

/**
 * Detect tag36h11 tags in a binary dark mask (1 = dark). `roi`, when given, only admits components whose
 * centre falls inside it (ROI re-detection).
 */
export function detectTags(luma: LumaPlane, roi?: Roi | null): TagDetection[] {
  const w = luma.width;
  const h = luma.height;
  if (w === 0 || h === 0) return [];
  const mask = dilateMask(strictDarkMask(luma), w, h);
  return detectTagsMask(luma, mask, w, h, roi ?? null);
}

function detectTagsMask(luma: LumaPlane, mask: Uint8Array, w: number, h: number, roi: Roi | null): TagDetection[] {
  const out: TagDetection[] = [];
  if (w === 0 || h === 0 || mask.length < w * h) return out;
  // A tag is at most ~1/3 of the frame across at any sane distance; larger dark blobs are the data area.
  const maxSide = Math.max(Math.floor(Math.min(w, h) / 3), 24);
  for (const comp of darkComponents(mask, w, h, maxSide)) {
    const { x0, y0, x1, y1, count, boundary, tooBig } = comp;
    if (tooBig || count < 100) continue;
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < 12 || bh < 12 || bw / bh > 2.2 || bh / bw > 2.2) continue;
    const fill = count / (bw * bh);
    // Floor is low on purpose: under blur the strict mask erodes a tag's black ring, so a real tag can fill
    // ~0.2 of its bbox. The 36-bit Hamming match (<= 2 errors) is the real gate.
    if (fill < 0.15 || fill >= 0.95) continue;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    if (roi && (cx < roi[0] || cx > roi[2] || cy < roi[1] || cy > roi[3])) continue;
    const hull = convexHull(boundary);
    if (hull.length < 4) continue;
    // Diagonal extremes of the hull are the quad's corners.
    const corners: [number, number][] = [];
    const dirs: readonly (readonly [number, number])[] = [
      [1, 1],
      [1, -1],
      [-1, -1],
      [-1, 1],
    ];
    let ok = true;
    for (let i = 0; i < 4; i++) {
      const [dx, dy] = dirs[i] as readonly [number, number];
      let best: [number, number] | null = null;
      let bestV = -Infinity;
      for (const p of hull) {
        const v = p[0] * dx + p[1] * dy;
        if (v > bestV) {
          bestV = v;
          best = p;
        }
      }
      if (!best) {
        ok = false;
        break;
      }
      corners.push(best);
      if (corners.slice(0, i).some((q) => Math.hypot(q[0] - best[0], q[1] - best[1]) < 2)) ok = false;
    }
    if (!ok) continue;
    const quad = cyclicOrder(corners);
    // Quad sanity: convex, roughly square, area fills its bbox.
    const area = Math.abs(signedArea(quad));
    // A rotated + foreshortened tag fills ~0.5 of its bbox; attached black cells grow the bbox without
    // growing the quad, so the floor is 0.3, not 0.5. Decode (Hamming <= 2) is the real gate.
    if (area < 0.3 * bw * bh) continue;
    const edge = (i: number): number => {
      const a = quad[i] as [number, number];
      const b = quad[(i + 1) % 4] as [number, number];
      return Math.hypot(a[0] - b[0], a[1] - b[1]);
    };
    const lens = [edge(0), edge(1), edge(2), edge(3)];
    const lo = Math.min(...lens);
    const hi = Math.max(...lens);
    if (lo < 4 || hi / lo > 2.5) continue;
    const refined = refineQuad(boundary, quad) ?? quad;
    const dec = decodeQuad(luma, refined);
    if (!dec) continue;
    const code = codeForId(dec.id);
    if (code === null) continue;
    out.push({ id: dec.id, code, corners: refined, rotation: dec.rotation, hamming: dec.hamming, centre: [cx, cy] });
  }
  out.sort((a, b) => a.id - b.id);
  const dedup: TagDetection[] = [];
  for (const t of out) {
    if (!dedup.some((u) => u.id === t.id && Math.hypot(u.centre[0] - t.centre[0], u.centre[1] - t.centre[1]) < 4)) dedup.push(t);
  }
  return dedup;
}

/**
 * Detect tags on a 2x bilinear-upscaled luma plane, with corners scaled back to the original frame.
 * Upscaling restores the 1-module border thickness the binary-component fit needs in the sub-4 px/module
 * tilted regime. A fallback for when the normal pass finds too few tags — it costs ~4x the normal detection,
 * so callers run it only when the normal pass finds too few tags.
 */
export function detectTagsUpscaled(luma: LumaPlane, roi?: Roi | null): TagDetection[] {
  const { width: w, height: h } = luma;
  if (w === 0 || h === 0) return [];
  const w2 = w * 2;
  const h2 = h * 2;
  const data = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      // Centre of the output pixel in input coordinates.
      const sx = (x + 0.5) / 2 - 0.5;
      const sy = (y + 0.5) / 2 - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
      const x1 = Math.min(x0 + 1, w - 1);
      const y1 = Math.min(y0 + 1, h - 1);
      const fx = sx - x0;
      const fy = sy - y0;
      const a = luma.data[y0 * w + x0] as number;
      const b = luma.data[y0 * w + x1] as number;
      const c = luma.data[y1 * w + x0] as number;
      const d = luma.data[y1 * w + x1] as number;
      data[y * w2 + x] = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
    }
  }
  const big: LumaPlane = { width: w2, height: h2, data };
  const roi2: Roi | null = roi ? [roi[0] * 2, roi[1] * 2, roi[2] * 2, roi[3] * 2] : null;
  return detectTags(big, roi2).map((t) => ({
    ...t,
    corners: t.corners.map(([x, y]) => [x / 2, y / 2] as readonly [number, number]),
    centre: [t.centre[0] / 2, t.centre[1] / 2] as readonly [number, number],
  }));
}

/** Grid sizes a v3 frame may use (same as v2: 120/152). */
const V3_GRID_SIZES: readonly number[] = [120, 152];

/**
 * Corner sets for the tag groups in `tags` — one per code with at least two tags (the minimum to lock).
 * Each set's points are the tag-zone centres in image coordinates (the anchor centres of the v3 layout);
 * missing corners are projected through the least-squares tag fit at the best grid-size estimate, and the
 * mid-edge anchors are attached from the finder detector's mid clusters when given. The set carries
 * `version: 3` and the group's tag code, so the receiver samples it with the v3 layout of that code.
 */
export function cornerSetsFromTags(tags: readonly TagDetection[], midClusters: readonly AnchorCluster[] = []): CornerSet[] {
  const out: CornerSet[] = [];
  for (const code of [0, 1] as const) {
    const group = tags.filter((t) => t.code === code);
    if (group.length < 2) continue;
    // Pixels per module from the tag edges, and the grid size from the tag-centre geometry: adjacent
    // corners are (n−8) cells apart, diagonal corners (n−8)·√2.
    let unitSum = 0;
    let unitN = 0;
    for (const t of group) {
      for (let i = 0; i < 4; i++) {
        const a = t.corners[i] as readonly [number, number];
        const b = t.corners[(i + 1) % 4] as readonly [number, number];
        unitSum += Math.hypot(b[0] - a[0], b[1] - a[1]) / TAG_SIZE;
        unitN++;
      }
    }
    const unit = unitSum / Math.max(1, unitN);
    if (!(unit > 0)) continue;
    let nEstSum = 0;
    let nEstN = 0;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i] as TagDetection;
        const b = group[j] as TagDetection;
        const ca = cornerForId(a.id);
        const cb = cornerForId(b.id);
        if (ca === null || cb === null) continue;
        const diff = Math.abs(ca - cb);
        const factor = diff === 2 ? Math.SQRT2 : 1;
        nEstSum += Math.hypot(b.centre[0] - a.centre[0], b.centre[1] - a.centre[1]) / unit / factor + TAG_SIZE;
        nEstN++;
      }
    }
    const nEst = nEstN > 0 ? nEstSum / nEstN : V3_GRID_SIZES[0];
    const n = V3_GRID_SIZES.slice().sort((a, b) => Math.abs(a - (nEst as number)) - Math.abs(b - (nEst as number)))[0] as number;
    // Least-squares pose over every tag corner of the code, with outlier rejection (`fitTagPose`).
    const src: [number, number][] = [];
    const dst: [number, number][] = [];
    const tagOf: number[] = [];
    const origins = tagOrigins(n);
    group.forEach((t, ti) => {
      const corner = cornerForId(t.id);
      if (corner === null) return;
      const mc = tagModuleCorners(t, origins[corner] as readonly [number, number]);
      for (let k = 0; k < 4; k++) {
        src.push(mc[k] as [number, number]);
        dst.push(t.corners[k] as [number, number]);
        tagOf.push(ti);
      }
    });
    const fit = fitTagPose(src, dst, tagOf);
    if (!fit) continue;
    const [h, maxRes] = fit;
    const centers = tagCenters(n);
    const points: [number, number][] = [0, 1, 2, 3].map((corner) => {
      const t = group.find((g) => cornerForId(g.id) === corner);
      if (t) return [t.centre[0], t.centre[1]] as [number, number];
      const [x, y] = project(h, (centers[corner] as readonly [number, number])[0], (centers[corner] as readonly [number, number])[1]);
      return [x, y] as [number, number];
    });
    out.push({
      points,
      unit,
      score: group.length,
      mids: attachMids(points, unit, midClusters),
      version: APRILTAG_CODEC_VERSION,
      tagCode: code,
      tagCornerErrorPx: maxRes,
    });
  }
  return out;
}
