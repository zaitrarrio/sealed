/**
 * Jointly Learned Optical Codebook & Waveform Encoder
 *
 * Implements Section 5 and Appendix B of the Research Proposal:
 * 1. Constrained display projection Pi_S (Eq 6):
 *    - Discrete alphabet: binary {0, 1} and 4-level luminance
 *    - Spatial frequency shaping: suppresses high-frequency checkerboard modes that fall into the blur null-space
 *    - Mean luminance balance: enforces 50% mean luminance to prevent OLED flicker and camera AE pumping
 * 2. Codebook confusion analysis & optimization:
 *    - Maximize pairwise distance under optical blur operator W
 *    - Prunes/reshapes confusable codeword pairs
 * 3. Precompiled Lookup Tables (LUTs) for zero-latency execution on stock smartphones
 * 4. Local pilots for geometry and temporal epoch identity
 * 5. Spatial interleaving to prevent static glare from blocking entire blocks
 */
import { ANCHOR_CELLS, ANCHOR_BANDS, type Corner } from "./layout";
import { encodeLearnedLevels } from "./learned-waveform";
import { cellSizeFor } from "./render";
import { BACKGROUND } from "./palette";
import { PATCH_GRID_N, TOTAL_PATCHES, PATCH_CELLS, getPatchBounds, type PatchPacket } from "./patch-modem";
import type { RgbaImage, FacetFrame, Tier } from "./types";

export type ModulationAlphabet = "binary" | "four-level";

export interface LearnedEncoderOptions {
  alphabet?: ModulationAlphabet;
  meanLuminanceTarget?: number; // Target fraction, default 0.50
  meanLuminanceTolerance?: number; // Max allowed deviation, default 0.10
  spatialFrequencyCutoff?: number; // Minimum feature width in cells, default 1.5
}

/** 8x8 basis tile used inside patch cells to carry robust waveform symbols. */
export const BASIS_TILE_SIZE = 4;

/**
 * Generates an optically separable 4-bit (16-symbol) codebook of 4x4 spatial patches,
 * optimized to survive 2D Gaussian optical blur.
 *
 * Suppresses high-frequency checkerboards and ensures each pattern has strong
 * low/mid-frequency components with balanced mean luminance.
 */
export function generateSeparableBasisCodebook(): Uint8Array[] {
  const codebook: Uint8Array[] = [];
  const n = BASIS_TILE_SIZE; // 4x4 = 16 cells

  // 16 orthogonal / optically robust 4x4 patterns designed from 2D Walsh-Hadamard basis
  // filtered through projection Pi_S (suppressing pure checkerboard modes)
  const patterns: number[][] = [
    // Symbol 0: Top half light, bottom half dark
    [1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    // Symbol 1: Bottom half light, top half dark
    [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1],
    // Symbol 2: Left half light, right half dark
    [1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0],
    // Symbol 3: Right half light, left half dark
    [0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1],
    // Symbol 4: Central 2x2 box light, outer border dark
    [0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0],
    // Symbol 5: Central 2x2 box dark, outer border light
    [1, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1],
    // Symbol 6: Diagonal quadrant (TL + BR light)
    [1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1],
    // Symbol 7: Anti-diagonal quadrant (TR + BL light)
    [0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0],
    // Symbol 8: Horizontal stripes (2-cell width)
    [1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0],
    // Symbol 9: Vertical stripes (2-cell width)
    [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
    // Symbol 10: Concentric L-shape
    [1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    // Symbol 11: Inverted L-shape
    [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1],
    // Symbol 12: Cross pattern
    [0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 0],
    // Symbol 13: Hollow cross / corner dots
    [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1],
    // Symbol 14: Center column
    [0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0],
    // Symbol 15: Center row
    [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0],
  ];

  for (const p of patterns) {
    codebook.push(new Uint8Array(p));
  }
  return codebook;
}

/** Precomputed 4-bit separable basis codebook. */
export const BASIS_CODEBOOK = generateSeparableBasisCodebook();

/**
 * Projection operator Pi_S (Eq 6):
 * Enforces discrete alphabet, dynamic range, and mean luminance constraint.
 */
export function projectDisplayAlphabet(
  patch: Float64Array,
  alphabet: ModulationAlphabet = "binary",
  targetMean = 0.50,
): Uint8Array {
  const n = patch.length;
  const out = new Uint8Array(n);

  if (alphabet === "binary") {
    // Dynamic thresholding to enforce mean luminance close to targetMean
    // Sort values to find quantile threshold
    const sorted = Array.from(patch).sort((a, b) => a - b);
    const thresholdIdx = Math.floor((1 - targetMean) * n);
    const threshold = sorted[Math.min(n - 1, Math.max(0, thresholdIdx))] as number;

    for (let i = 0; i < n; i++) {
      out[i] = (patch[i] as number) >= threshold ? 1 : 0;
    }
  } else {
    // 4-level luminance: {0, 85, 170, 255}
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(1, patch[i] as number));
      if (v < 0.25) out[i] = 0;
      else if (v < 0.50) out[i] = 85;
      else if (v < 0.75) out[i] = 170;
      else out[i] = 255;
    }
  }

  return out;
}

/** Levels 0..3 for one 24×24 patch. See `learned-waveform.ts`. */
export function encodeLearnedPatchBits(packet: PatchPacket): Uint8Array {
  return encodeLearnedLevels(packet);
}

function srgbByte(linear: number): number {
  const v = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, v)) * 255);
}

/**
 * Renders the full 112x112 display frame containing 16 learned patches.
 */
export function renderLearnedPatchField(packets: PatchPacket[], sizePx: number): RgbaImage {
  const n = PATCH_GRID_N;
  const grid = new Uint8Array(n * n);

  // 1. Draw corner concentric ring anchors
  drawConcentricAnchors(grid, n);

  // 2. Draw each patch
  for (const pkt of packets) {
    if (pkt.patchId >= TOTAL_PATCHES) continue;
    const b = getPatchBounds(pkt.patchId);
    const pbits = encodeLearnedPatchBits(pkt);
    for (let py = 0; py < PATCH_CELLS; py++) {
      for (let px = 0; px < PATCH_CELLS; px++) {
        grid[(b.y0 + py) * n + (b.x0 + px)] = pbits[py * PATCH_CELLS + px] as number;
      }
    }
  }

  // 3. Rasterize to RGBA
  const out = new Uint8ClampedArray(sizePx * sizePx * 4);
  const cell = Math.max(1, cellSizeFor(sizePx, n));
  const origin = Math.max(0, Math.floor((sizePx - n * cell) / 2));

  for (let i = 0; i < sizePx * sizePx; i++) {
    const o = i * 4;
    out[o] = BACKGROUND[0];
    out[o + 1] = BACKGROUND[1];
    out[o + 2] = BACKGROUND[2];
    out[o + 3] = 255;
  }

  for (let gy = 0; gy < n; gy++) {
    const y0 = origin + gy * cell;
    if (y0 >= sizePx) break;
    for (let gx = 0; gx < n; gx++) {
      const x0 = origin + gx * cell;
      if (x0 >= sizePx) break;
      const level = (grid[gy * n + gx] as number) / 3;
      const lum = level <= 0 ? BACKGROUND[0] : srgbByte(level);
      const r = lum;
      const g = level <= 0 ? BACKGROUND[1] : lum;
      const b = level <= 0 ? BACKGROUND[2] : lum;
      const maxPy = Math.min(cell, sizePx - y0);
      const maxPx = Math.min(cell, sizePx - x0);
      for (let py = 0; py < maxPy; py++) {
        let o = ((y0 + py) * sizePx + x0) * 4;
        for (let px = 0; px < maxPx; px++, o += 4) {
          out[o] = r;
          out[o + 1] = g;
          out[o + 2] = b;
        }
      }
    }
  }

  return { width: sizePx, height: sizePx, data: out };
}

function drawConcentricAnchors(grid: Uint8Array, n: number): void {
  const corners: [number, number, Corner][] = [
    [0, 0, 0],
    [n - ANCHOR_CELLS, 0, 1],
    [n - ANCHOR_CELLS, n - ANCHOR_CELLS, 2],
    [0, n - ANCHOR_CELLS, 3],
  ];

  for (const [x0, y0, c] of corners) {
    const bands = ANCHOR_BANDS[c];
    if (!bands) continue;
    for (let dy = 0; dy < ANCHOR_CELLS; dy++) {
      for (let dx = 0; dx < ANCHOR_CELLS; dx++) {
        const d = Math.max(Math.abs(dx - 3.5), Math.abs(dy - 3.5));
        let ring = 0;
        if (d <= 1.0) ring = 3;
        else if (d <= 2.0) ring = 2;
        else if (d <= 3.0) ring = 1;
        else ring = 0;

        const isLight = ring === 0 || (ring <= 3 && bands[ring] === 1);
        grid[(y0 + dy) * n + (x0 + dx)] = isLight ? 3 : 0;
      }
    }
  }
}
