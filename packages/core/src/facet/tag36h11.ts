/**
 * tag36h11 codewords and bit layout (leaf module, no imports).
 *
 * From AprilRobotics/apriltag (`tag36h11.c`, BSD-2-Clause, (C) Regents of the University of Michigan).
 * Only the eight IDs this port uses are embedded: 0-3 for code A, 10-13 for code B. Kept in its own module
 * so both the detector (`apriltag.ts`) and the layout (`layout.ts`, which paints the tags) can use it
 * without a module cycle.
 */

/** Tag footprint in modules (6x6 data + 1-module black border). Tags occupy the finders' 8x8 corner zones. */
export const TAG_SIZE = 8;

/** Code A tags (corners TL, TR, BR, BL) and code B tags. */
export const CODE_A_IDS: readonly [number, number, number, number] = [0, 1, 2, 3];
export const CODE_B_IDS: readonly [number, number, number, number] = [10, 11, 12, 13];

/**
 * tag36h11 codewords for the eight IDs above, in ID order [0, 1, 2, 3, 10, 11, 12, 13]
 * (AprilRobotics/apriltag `tag36h11.c`). Verbatim from tauri's `apriltag.rs`.
 */
export const CODEWORDS: readonly bigint[] = [
  0x0000000d7e00984bn,
  0x0000000dda664ca7n,
  0x0000000dc4a1c821n,
  0x0000000e17b470e9n,
  0x000000033eb19ca6n,
  0x00000003f76eb0f8n,
  0x0000000469a97414n,
  0x000000045dcfe0b0n,
];

/** All eight IDs, in the same order as [`CODEWORDS`]. */
export const ALL_IDS: readonly number[] = [0, 1, 2, 3, 10, 11, 12, 13];

/** Data-cell x of bit `i` in tag coordinates 1..=6 (`tag36h11.c`). */
export const BIT_X: readonly number[] = [
  1, 2, 3, 4, 5, 2, 3, 4, 3, 6, 6, 6, 6, 6, 5, 5, 5, 4, 6, 5, 4, 3, 2, 5, 4, 3, 4, 1, 1, 1, 1, 1,
  2, 2, 2, 3,
];

/** Data-cell y of bit `i` in tag coordinates 1..=6 (`tag36h11.c`). */
export const BIT_Y: readonly number[] = [
  1, 1, 1, 1, 1, 2, 2, 2, 3, 1, 2, 3, 4, 5, 2, 3, 4, 3, 6, 6, 6, 6, 6, 5, 5, 5, 4, 6, 5, 4, 3, 2,
  5, 4, 3, 4,
];

/**
 * Maximum Hamming distance accepted for a decode (h = 11, so up to 5 bit errors are correctable in
 * principle; 2 keeps false tags out).
 */
export const MAX_HAMMING = 2;

/** Tag ID for `code` (0 = A, 1 = B) at corner `corner` (0 TL, 1 TR, 2 BR, 3 BL). */
export function tagIdFor(code: 0 | 1, corner: number): number | null {
  const ids = code === 0 ? CODE_A_IDS : CODE_B_IDS;
  return corner >= 0 && corner < 4 ? (ids[corner] as number) : null;
}

/** Which code (0 = A, 1 = B) an ID belongs to, if it is one of ours. */
export function codeForId(id: number): 0 | 1 | null {
  if ((CODE_A_IDS as readonly number[]).includes(id)) return 0;
  if ((CODE_B_IDS as readonly number[]).includes(id)) return 1;
  return null;
}

/** Codeword for one of our eight IDs. */
export function codewordFor(id: number): bigint | null {
  const k = ALL_IDS.indexOf(id);
  return k >= 0 ? (CODEWORDS[k] as bigint) : null;
}

/** Corner index (0 TL, 1 TR, 2 BR, 3 BL) of a tag ID within its code, or null for other IDs. */
export function cornerForId(id: number): number | null {
  const a = (CODE_A_IDS as readonly number[]).indexOf(id);
  if (a >= 0) return a;
  const b = (CODE_B_IDS as readonly number[]).indexOf(id);
  return b >= 0 ? b : null;
}

/**
 * Is module `(dr, dc)` of tag `id` dark? `dr`, `dc` in 0..8. Border ring dark; data cells follow the
 * codeword (bit 1 = light, bit 0 = dark, bit `i` read MSB-first: bit `(35 - i)`).
 */
export function tagDark(id: number, dr: number, dc: number): boolean {
  if (dr === 0 || dr === TAG_SIZE - 1 || dc === 0 || dc === TAG_SIZE - 1) return true;
  const code = codewordFor(id);
  if (code === null) return true;
  for (let i = 0; i < 36; i++) {
    if ((BIT_X[i] as number) === dc && (BIT_Y[i] as number) === dr) {
      return ((code >> BigInt(35 - i)) & 1n) === 0n;
    }
  }
  return true;
}
