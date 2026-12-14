/**
 * Facet tier table (spec §7.2, §7.3, §7.7; ADR-0008, ADR-0010, ADR-0025).
 *
 * Every number here is part of the wire contract for codec version 2: grid size, bits per cell, symbol size T
 * and the RS(255,207) codeword count per frame must agree between sender and receiver. Codec v1 grids were
 * 112/112/144 cells with corner anchors only; v2 grids are 120/120/152 cells with corner anchors plus a 6 × 6
 * mid-edge anchor on each edge (ADR-0025). The grid size alone identifies v1 (112/144) but not v2 vs v3: v3
 * (Phase 4 experiment) reuses the v2 sizes with AprilTag corners, so the header version nibble is the
 * authority for 120/152 (see `gridVersionForSize`).
 */
import { planOtiForLength, type Oti } from "../fec/index";
import type { CapabilityMeasurement, FecLevel, Tier } from "./types";

export interface TierSpec {
  readonly tier: Tier;
  /** Grid side N in cells (0 for T0, which is a QR code). */
  readonly grid: number;
  /** Total bits per data cell: color bits (most significant) + shape bits. 0 for T0. */
  readonly bitsPerCell: number;
  /** Colour bits per cell (log2 of palette size for grid tiers). */
  readonly colorBits: number;
  /** Shape bits per cell: 4 for T1–T3, 0 for the colour-only palette modes (Mono/Quad/Octal). */
  readonly shapeBits: number;
  /** Palette size (4 or 8; 0 for T0). */
  readonly colors: number;
  /** Nominal data frames per second at 60 Hz. */
  readonly dataFps: number;
  /** Display refreshes (60 Hz) each frame is held for; double on 120 Hz displays. */
  readonly holdRefreshes60: number;
  /** RaptorQ symbol size T in bytes: the payload of one data frame. */
  readonly symbolSize: number;
  /** Inner Reed-Solomon code length n (0 for T0, where QR's own EC applies). */
  readonly rsN: number;
  /** Inner Reed-Solomon code dimension k. */
  readonly rsK: number;
  /** RS codewords per frame. */
  readonly codewords: number;
  /**
   * Largest RaptorQ source block (K) the sender plans. Spec §7.5 allows up to 8 segments per block; Facet caps K
   * so a block decodes in about a second on a phone CPU (RaptorQ decoding is roughly cubic in K).
   */
  readonly maxSourceSymbolsPerBlock: number;
}

export const TIERS: Record<Tier, TierSpec> = {
  0: { tier: 0, grid: 0, bitsPerCell: 0, colorBits: 0, shapeBits: 0, colors: 0, dataFps: 10, holdRefreshes60: 6, symbolSize: 840, rsN: 0, rsK: 0, codewords: 0, maxSourceSymbolsPerBlock: 256 },
  1: { tier: 1, grid: 120, bitsPerCell: 6, colorBits: 2, shapeBits: 4, colors: 4, dataFps: 10, holdRefreshes60: 6, symbolSize: 7240, rsN: 255, rsK: 207, codewords: 35, maxSourceSymbolsPerBlock: 256 },
  2: { tier: 2, grid: 120, bitsPerCell: 7, colorBits: 3, shapeBits: 4, colors: 8, dataFps: 15, holdRefreshes60: 4, symbolSize: 8280, rsN: 255, rsK: 207, codewords: 40, maxSourceSymbolsPerBlock: 256 },
  3: { tier: 3, grid: 152, bitsPerCell: 7, colorBits: 3, shapeBits: 4, colors: 8, dataFps: 20, holdRefreshes60: 3, symbolSize: 14072, rsN: 255, rsK: 207, codewords: 68, maxSourceSymbolsPerBlock: 192 },
  4: { tier: 4, grid: 112, bitsPerCell: 1, colorBits: 1, shapeBits: 0, colors: 2, dataFps: 30, holdRefreshes60: 2, symbolSize: 48, rsN: 0, rsK: 0, codewords: 16, maxSourceSymbolsPerBlock: 256 },
  // 4-level gray. Per-patch RS(105, 71) is applied in the waveform.
  5: { tier: 5, grid: 112, bitsPerCell: 2, colorBits: 2, shapeBits: 0, colors: 4, dataFps: 30, holdRefreshes60: 2, symbolSize: 64, rsN: 0, rsK: 0, codewords: 16, maxSourceSymbolsPerBlock: 256 },
  // Colour-only palette modes ported from sealed-tauri (codec v4): no shape bits, full-cell colour.
  // Mono 120-grid: 6 codewords × 255 × 8 = 12,240 of 13,592 data cells. Quad/Octal reuse the 152 grid.
  6: { tier: 6, grid: 120, bitsPerCell: 1, colorBits: 1, shapeBits: 0, colors: 2, dataFps: 10, holdRefreshes60: 6, symbolSize: 1240, rsN: 255, rsK: 207, codewords: 6, maxSourceSymbolsPerBlock: 256 },
  7: { tier: 7, grid: 152, bitsPerCell: 2, colorBits: 2, shapeBits: 0, colors: 4, dataFps: 15, holdRefreshes60: 4, symbolSize: 4344, rsN: 255, rsK: 207, codewords: 21, maxSourceSymbolsPerBlock: 256 },
  8: { tier: 8, grid: 152, bitsPerCell: 3, colorBits: 3, shapeBits: 0, colors: 8, dataFps: 20, holdRefreshes60: 3, symbolSize: 6624, rsN: 255, rsK: 207, codewords: 32, maxSourceSymbolsPerBlock: 256 },
};

/** Palette-mode tiers (sealed-tauri Mono/Quad/Octal): colour-only, codec v4 only. */
export type PaletteTier = 6 | 7 | 8;
export const PALETTE_TIERS: readonly PaletteTier[] = [6, 7, 8];
export const PALETTE_LABELS: Record<PaletteTier, string> = { 6: "Mono", 7: "Quad", 8: "Octal" };
export function isPaletteTier(t: Tier): t is PaletteTier {
  return t === 6 || t === 7 || t === 8;
}
/** Reverse-key palette capability mask bit for a palette tier (Mono=1, Quad=2, Octal=4). */
export function paletteMaskBit(t: PaletteTier): number {
  return 1 << (t - 6);
}
export const PALETTE_MASK_ALL = 0b111;

/**
 * Negotiated inner-FEC levels (codec v4), uniform across grid tiers 1–3 and palette tiers 6–8.
 * Codeword count is fixed per tier; parity trades directly against symbol size:
 * symbolSize = floor(codewords × rsK / 8) × 8 (RaptorQ Al = 8), exactly as the historical
 * FEC-1 sizes (T1 7,240 = floor(35×207/8)×8, etc.).
 * Erasure budget per codeword: margin-guarded ladder accepts 2e+f ≤ parity−8 (errors e,
 * erasures f); the CRC-gated deep rung erases the full parity. So FEC-0/1/2 guard at
 * 24/40/56 and deep-erase 32/48/64 bytes per codeword.
 */
export const FEC_LEVELS: readonly FecLevel[] = [0, 1, 2];
export const FEC_PARITY: Record<FecLevel, number> = { 0: 32, 1: 48, 2: 64 };
export const FEC_RS_K: Record<FecLevel, number> = { 0: 223, 1: 207, 2: 191 };
export const DEFAULT_FEC_LEVEL: FecLevel = 1;
export function isFecLevel(v: unknown): v is FecLevel {
  return v === 0 || v === 1 || v === 2;
}
export function parseFecLevel(v: unknown): FecLevel {
  return isFecLevel(v) ? v : DEFAULT_FEC_LEVEL;
}
/** GMD erasure ladder for a parity: 0,8,… up to parity−8 (the margin-guarded radius). */
export function erasureLadder(parity: number): number[] {
  const out: number[] = [];
  for (let e = 0; e <= parity - 8; e += 8) out.push(e);
  return out;
}
/** Symbol size (bytes/frame) of a grid/palette tier at an FEC level. Non-grid tiers keep their fixed size. */
export function symbolSizeFor(tier: Tier, fecLevel: FecLevel = DEFAULT_FEC_LEVEL): number {
  const spec = TIERS[tier];
  if (spec.rsN === 0) return spec.symbolSize;
  return Math.floor((spec.codewords * FEC_RS_K[fecLevel]) / 8) * 8;
}
/** True when a stream needs codec v4: a palette tier, or an FEC level other than the historical FEC-1. */
export function needsCodecV4(tier: Tier, fecLevel: FecLevel = DEFAULT_FEC_LEVEL): boolean {
  return isPaletteTier(tier) || (TIERS[tier].rsN > 0 && fecLevel !== DEFAULT_FEC_LEVEL);
}

/** Grid tiers decoded by the Facet grid path: T1–T3 (colour+shape) and Mono/Quad/Octal (colour-only). */
export type GridTier = 1 | 2 | 3 | 6 | 7 | 8;

/** Codec v1 grid sizes (ADR-0025): v1 frames have corner anchors only and no mid-edge anchors. */
export const V1_GRID: Record<1 | 2 | 3, number> = { 1: 112, 2: 112, 3: 144 };

/**
 * Codec version of a grid frame. The header version nibble is the authority: pass the decoded header's
 * version and the size only checks compatibility (v1 with 112/144, v2 or v3 with 120/152 — the size alone
 * cannot tell v2 from v3). Without a nibble this is the pre-header inference the detector uses (120/152 → 2,
 * 112/144 → 1); callers that already hold a header must pass its version. Null for an incompatible pair or
 * an unknown size.
 */
export function gridVersionForSize(n: number, headerVersion?: number): 1 | 2 | 3 | 4 | null {
  if (headerVersion !== undefined) {
    if (headerVersion === 1) return n === V1_GRID[1] || n === V1_GRID[3] ? 1 : null;
    if (headerVersion === 2 || headerVersion === 3 || headerVersion === 4) return n === TIERS[1].grid || n === TIERS[3].grid ? (headerVersion as 2 | 3 | 4) : null;
    return null;
  }
  if (n === V1_GRID[1] || n === V1_GRID[3]) return 1;
  if (n === TIERS[1].grid || n === TIERS[3].grid) return 2;
  return null;
}

export function isTier(v: number): v is Tier {
  return Number.isInteger(v) && v >= 0 && v <= 8;
}

/** Receiver requirements per tier (spec §7.7). */
export interface TierRequirement {
  readonly minCaptureFps: number;
  readonly minPixelsPerCell: number;
  readonly maxDecodeMsPerFrame: number;
}

export const TIER_REQUIREMENTS: Record<1 | 2 | 3 | 6 | 7 | 8, TierRequirement> = {
  1: { minCaptureFps: 24, minPixelsPerCell: 4.0, maxDecodeMsPerFrame: 90 },
  2: { minCaptureFps: 50, minPixelsPerCell: 4.5, maxDecodeMsPerFrame: 60 },
  3: { minCaptureFps: 110, minPixelsPerCell: 5.0, maxDecodeMsPerFrame: 45 },
  // Palette modes: colour-only cells are far more tolerant; requirements mirror their frame rates.
  6: { minCaptureFps: 24, minPixelsPerCell: 4.0, maxDecodeMsPerFrame: 90 },
  7: { minCaptureFps: 50, minPixelsPerCell: 4.5, maxDecodeMsPerFrame: 60 },
  8: { minCaptureFps: 110, minPixelsPerCell: 5.0, maxDecodeMsPerFrame: 45 },
};

/** Highest tier whose requirements the measurement meets; T0 when none (spec §7.7). */
export function chooseTier(m: CapabilityMeasurement): Tier {
  for (const t of [3, 2, 1] as const) {
    const r = TIER_REQUIREMENTS[t];
    if (
      Number.isFinite(m.captureFps) &&
      Number.isFinite(m.pixelsPerCell) &&
      Number.isFinite(m.decodeMsPerFrame) &&
      m.captureFps >= r.minCaptureFps &&
      m.pixelsPerCell >= r.minPixelsPerCell &&
      m.decodeMsPerFrame >= 0 &&
      m.decodeMsPerFrame <= r.maxDecodeMsPerFrame
    ) {
      return t;
    }
  }
  return 0;
}

/**
 * QR sizes for T0 streams (ADR-0019). Each frame is one QR code, error correction L, holding the 12-byte header
 * and a symbol of `symbolSize` bytes as Base45 text; the symbol size is the largest multiple of 8 that fits the
 * version's alphanumeric capacity. Larger versions carry more per frame but need a sharper, closer view. The
 * receiver learns the size from the stream descriptor, so any of these interoperates.
 */
export const QR_PROFILES = [
  { qrVersion: 21, symbolSize: 840 },
  { qrVersion: 25, symbolSize: 1216 },
  { qrVersion: 30, symbolSize: 1664 },
  { qrVersion: 35, symbolSize: 2216 },
  { qrVersion: 40, symbolSize: 2848 },
] as const;

export const T0_MIN_SYMBOL = 64;
export const T0_MAX_SYMBOL = 2848;

/** Symbol sizes a T0 stream may use: multiples of 8 (RaptorQ Al) from 64 to 2848 bytes. */
export function isT0SymbolSize(n: number): boolean {
  return Number.isInteger(n) && n >= T0_MIN_SYMBOL && n <= T0_MAX_SYMBOL && n % 8 === 0;
}

/** Frame rates a T0 stream may use, as display refreshes per frame at 60 Hz (6 = 10 frames/s … 2 = 30 frames/s). */
export const QR_HOLDS = [6, 4, 3, 2] as const;

/** How a sender draws a T0 stream: bytes per code, codes on screen and frame hold. Saved per device (ADR-0020). */
export interface QrStreamSetting {
  symbolSize: number;
  codesPerScreen: 1 | 2 | 4;
  holdRefreshes60: number;
}

/** Version 21, one code, 10 frames/s: what every pairing read reliably before profiles existed. */
export const DEFAULT_QR_STREAM: Readonly<QrStreamSetting> = Object.freeze({ symbolSize: 840, codesPerScreen: 1, holdRefreshes60: 6 });

/**
 * Colour-grid tier for an open screen send, where the other device has not advertised a capability.
 * T1 is 10 frames/s and about 71 KB/s, the fastest tier a typical 30 fps camera can keep up with.
 * T2 (~121 KB/s) and T3 (~275 KB/s) need a faster camera, so they are used only when a receiver
 * advertises that it can decode them.
 */
export const OPEN_SCREEN_TIER: Tier = 1;

/** Validates a stored setting, falling back field by field to the default (old or hand-edited storage). */
export function qrStreamSetting(v: unknown): QrStreamSetting {
  const o = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof QrStreamSetting, unknown>>;
  const size = typeof o.symbolSize === "number" && isT0SymbolSize(o.symbolSize) ? o.symbolSize : DEFAULT_QR_STREAM.symbolSize;
  const codes = o.codesPerScreen === 2 || o.codesPerScreen === 4 ? o.codesPerScreen : 1;
  const hold = typeof o.holdRefreshes60 === "number" && (QR_HOLDS as readonly number[]).includes(o.holdRefreshes60) ? o.holdRefreshes60 : DEFAULT_QR_STREAM.holdRefreshes60;
  return { symbolSize: size, codesPerScreen: codes, holdRefreshes60: hold };
}

/** "v30 · 1,664 B × 2 at 20/s (≤ 65 KB/s)". */
export function describeQrStream(s: QrStreamSetting): string {
  const p = QR_PROFILES.find((q) => q.symbolSize === s.symbolSize);
  const fps = 60 / s.holdRefreshes60;
  const max = (s.symbolSize * s.codesPerScreen * fps) / 1024;
  return `${p ? `v${p.qrVersion} · ` : ""}${s.symbolSize.toLocaleString("en-US")} B × ${s.codesPerScreen} at ${fps}/s (≤ ${max.toFixed(0)} KB/s)`;
}

export function isDefaultQrStream(s: QrStreamSetting): boolean {
  return s.symbolSize === DEFAULT_QR_STREAM.symbolSize && s.codesPerScreen === DEFAULT_QR_STREAM.codesPerScreen && s.holdRefreshes60 === DEFAULT_QR_STREAM.holdRefreshes60;
}

/**
 * RaptorQ OTI for streaming `length` bytes at `tier` (Al = 8, N = 1). T0 streams may use a larger symbol size
 * (`symbolSize`, see QR_PROFILES); grid tiers always use their fixed size.
 */
export function planStreamOti(length: number, tier: Tier, symbolSize?: number): Oti {
  const spec = TIERS[tier];
  const t = symbolSize !== undefined ? symbolSize : spec.symbolSize;
  if (tier === 0 && !isT0SymbolSize(t)) throw new RangeError(`invalid T0 symbol size ${t}`);
  return planOtiForLength(length, t, spec.maxSourceSymbolsPerBlock, 8);
}
