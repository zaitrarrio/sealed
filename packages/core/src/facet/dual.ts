/**
 * Dual-code side-by-side (Phase 2 of the sealed-tauri transmission port).
 *
 * Two ordinary v2 frames of ONE stream (same stream_id, same tier, disjoint SBN/ESI ranges) are shown at once,
 * side by side along the display's long side. The receiver decodes both in a single frame push, so the symbol
 * rate roughly doubles when both codes read. No wire change: each code is a normal frame; a single-code receiver
 * simply reads whichever code it locks onto first, and the RaptorQ assembler dedupes by (SBN, ESI).
 *
 * Placement is a port of tauri's `dualPlacement` (app/src/lib/profiles.ts): the pair goes along the long side,
 * at the largest integer scale that fits both codes, and only when that scale stays at >= 4 px/module AND the
 * pair covers more area than one code alone (a 4:3 panel fails the area test; a 16:9 panel passes).
 *
 * Receiver feasibility (the part the sender cannot see, so the UI gates on the best available proxy — this
 * phone's own decoder build): the filming phone's capture downsamples the long side, so each code spans at
 * most half of it. On the JavaScript path the long side is capped at 1024 px (see the frame-convert probe), so
 * a dual code reads at most (1024/2) / sideModules px/cell: T1 4.13 (just above its 4.0 floor — marginal),
 * T2 4.13 (below its 4.5 floor), T3 3.28 (below its 5.0 floor; measured ≤ 3.16 px/cell with framing margin).
 * Dual T3 is therefore effectively native-path-only; dual T2 likewise needs the native decoder. The native
 * path sees the full 1920 px long side, where all three tiers clear their floors.
 */
import { QUIET_CELLS } from "./layout";
import { BACKGROUND } from "./palette";
import { TIERS, TIER_REQUIREMENTS, type GridTier } from "./tiers";
import type { RgbaImage } from "./types";

/** Minimum device pixels per module that still renders crisply (tauri MIN_PX_PER_MODULE). */
export const MIN_PX_PER_MODULE = 4;

/** Integer pixels-per-module that fits `side` modules into `availPx`. */
export function integerScale(availPx: number, sideModules: number): number {
  return Math.max(1, Math.floor(availPx / sideModules));
}

export interface DualPlacement {
  /** `x` places the second code to the right; `y` places it below. */
  axis: "x" | "y";
  /** Device pixels per module, shared by both codes. */
  scale: number;
}

/**
 * Two squares along the long side, when that pair stays at {@link MIN_PX_PER_MODULE} and covers more area than
 * one square. A 4:3 panel fails the area test; a 16:9 panel passes.
 */
export function dualPlacement(availW: number, availH: number, sideModules: number): DualPlacement | null {
  if (availW < 8 || availH < 8 || sideModules < 1) return null;
  const landscape = availW >= availH;
  const along = landscape ? availW : availH;
  const across = landscape ? availH : availW;
  const scale = Math.min(integerScale(along / 2, sideModules), integerScale(across, sideModules));
  if (scale < MIN_PX_PER_MODULE) return null;
  const single = integerScale(Math.min(availW, availH), sideModules);
  if (2 * scale * scale <= single * single) return null;
  return { axis: landscape ? "x" : "y", scale };
}

/** Modules across one code including its quiet zone (grid cells + 2 quiet cells per side). */
export function dualSideModules(tier: GridTier): number {
  return TIERS[tier].grid + 2 * QUIET_CELLS;
}

/** `dualPlacement` for one grid tier's code size, or null when two codes do not fit this display. */
export function dualPlacementForTier(tier: GridTier, availW: number, availH: number): DualPlacement | null {
  return dualPlacement(availW, availH, dualSideModules(tier));
}

/** Which decoder reads the filming phone's frames: the JavaScript pixel decoder or the native grid decoder. */
export type DualDecoderPath = "js" | "native";

/** Long side of the capture, in pixels, that a decoder path sees (JS path: frame-convert cap; native: full frame). */
export const DUAL_CAPTURE_LONG_SIDE: Record<DualDecoderPath, number> = { js: 1024, native: 1920 };

/**
 * Best-case pixels per cell of one dual code on the filming phone: each code spans at most half the capture's
 * long side. An upper bound — framing margins and the gap between the codes only shrink it.
 */
export function dualReceiverPxPerCell(tier: GridTier, captureLongSide: number): number {
  return captureLongSide / 2 / dualSideModules(tier);
}

/**
 * True when a dual code of this tier stays readable on the filming phone's decoder path, i.e. its best-case
 * pixels-per-cell clears the tier's floor (TIER_REQUIREMENTS.minPixelsPerCell).
 */
export function dualReceiverFeasible(tier: GridTier, path: DualDecoderPath): boolean {
  return dualReceiverPxPerCell(tier, DUAL_CAPTURE_LONG_SIDE[path]) >= TIER_REQUIREMENTS[tier].minPixelsPerCell;
}

/**
 * The full dual-code gate for one tier on this display and decoder path: placement fits AND the filming phone
 * can still read a half-long code. Returns the placement, or null with the reason in `why` when it fails.
 */
export function dualFeasible(
  tier: GridTier,
  availW: number,
  availH: number,
  path: DualDecoderPath,
): { placement: DualPlacement | null; why: string | null } {
  const placement = dualPlacementForTier(tier, availW, availH);
  if (!placement) return { placement: null, why: "display-too-small" };
  if (!dualReceiverFeasible(tier, path)) {
    return {
      placement: null,
      why: path === "js" ? "needs-native-decoder" : "below-pixel-floor",
    };
  }
  return { placement, why: null };
}

/** Human-readable form of a `dualFeasible` failure, for the sender UI. */
export function dualBlockedReason(why: string | null, tier: GridTier, path: DualDecoderPath): string | null {
  if (why === "display-too-small") return "This screen is too narrow for two readable codes — showing one code.";
  if (why === "needs-native-decoder") {
    return (
      `Dual T${tier} needs the filming phone's native decoder: on the JavaScript decoder a half-screen code reads ` +
      `about ${dualReceiverPxPerCell(tier, DUAL_CAPTURE_LONG_SIDE.js).toFixed(2)} px/cell, below the T${tier} floor of ` +
      `${TIER_REQUIREMENTS[tier].minPixelsPerCell}. Showing one code.`
    );
  }
  if (why === "below-pixel-floor") return `Dual T${tier} falls below its pixels-per-cell floor on this decoder path — showing one code.`;
  void path;
  return null;
}

/**
 * Composes two square code images into one canvas, along `axis` with `gapPx` of background between them.
 * The images need not be the same size; the canvas is the union. Used by tests/probes; the app draws the two
 * Skia images at their slots instead.
 */
export function composeDual(a: RgbaImage, b: RgbaImage, axis: "x" | "y", gapPx = 8): RgbaImage {
  const w = axis === "x" ? a.width + gapPx + b.width : Math.max(a.width, b.width);
  const h = axis === "x" ? Math.max(a.height, b.height) : a.height + gapPx + b.height;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = BACKGROUND[0];
    data[i * 4 + 1] = BACKGROUND[1];
    data[i * 4 + 2] = BACKGROUND[2];
    data[i * 4 + 3] = 255;
  }
  const blit = (img: RgbaImage, ox: number, oy: number): void => {
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const s = (y * img.width + x) * 4;
        const d = ((oy + y) * w + ox + x) * 4;
        data[d] = img.data[s] as number;
        data[d + 1] = img.data[s + 1] as number;
        data[d + 2] = img.data[s + 2] as number;
        data[d + 3] = img.data[s + 3] as number;
      }
    }
  };
  blit(a, 0, 0);
  blit(b, axis === "x" ? a.width + gapPx : 0, axis === "x" ? 0 : a.height + gapPx);
  return { width: w, height: h, data };
}
