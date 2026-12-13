import { describe, expect, it } from "vitest";
import { encodeFrameHeader, headerCrcMatches } from "../../src/facet/header";
import { decodeStream, encodeStream, frameMask, type FrameIdentity } from "../../src/facet/grid";
import { gridLayout } from "../../src/facet/layout";
import type { GridTier } from "../../src/facet/tiers";

/**
 * Phase 1a (GMD deep rung): a codeword that fails the margin-guarded erasure ladder [0, 8, 16, 24, 32, 40]
 * gets one final retry erasing the 48 least-confident bytes (the full RS(255,207) radius), accepted only when
 * the assembled payload passes the header CRC-16. The retry is a single extra attempt per codeword — not a
 * ladder to 48 — and is offered only to codewords the CRC can vouch for (index < 64).
 */
function setup(tier: GridTier) {
  const layout = gridLayout(tier, 2);
  const payload = Uint8Array.from({ length: layout.symbolSize }, (_, i) => (i * 37 + 11) & 0xff);
  const id: FrameIdentity = { streamId: Uint8Array.from([1, 2, 3, 4]), tier, type: "data", sbn: 0, esi: 5 };
  const { mask } = frameMask(layout, id);
  const stream = encodeStream(layout, payload, mask)!;
  const header = encodeFrameHeader({ tier, type: "data", loop: false, signed: false, streamId: id.streamId, sbn: 0, esi: 5 }, payload);
  const crcCheck = (p: Uint8Array): boolean => headerCrcMatches(header, p);
  return { layout, payload, mask, stream, crcCheck };
}

/** Corrupts `count` bytes per codeword (positions spread deterministically, all in data positions), flagged low-confidence. */
function corrupt(stream: Uint8Array, codewords: number, count: number, only?: (c: number) => boolean): { received: Uint8Array; conf: Float32Array } {
  const received = Uint8Array.from(stream);
  const conf = new Float32Array(stream.length).fill(1);
  for (let c = 0; c < codewords; c++) {
    if (only && !only(c)) continue;
    for (let k = 0; k < count; k++) {
      const p = (k * 11 + c * 7) % 200;
      const j = p * codewords + c;
      received[j] = (received[j] as number) ^ 0x55;
      conf[j] = 0.01;
    }
  }
  return { received, conf };
}

describe("GMD deep erasure rung (Phase 1a)", () => {
  it("recovers a codeword with 45 low-confidence errors via erasures where hard decode fails", () => {
    const { layout, payload, mask, stream, crcCheck } = setup(1);
    const { received, conf } = corrupt(stream, layout.codewords, 45);
    // Hard decode alone (no CRC check, so no deep rung) drops the frame.
    const noCrc = decodeStream(layout, received, mask, conf);
    expect(noCrc.payload).toBeNull();
    expect(noCrc.failed).toBe(layout.codewords);
    expect(noCrc.deepRecovered).toBe(0);
    // With the CRC gate the 48-erasure retry recovers every codeword.
    const res = decodeStream(layout, received, mask, conf, undefined, undefined, Infinity, crcCheck);
    expect(res.failed).toBe(0);
    expect(res.deepRecovered).toBe(layout.codewords);
    expect(res.payload).not.toBeNull();
    expect(Array.from(res.payload!)).toEqual(Array.from(payload));
  });

  it("fails cleanly on garbage beyond correction (no miscorrection — CRC guard holds)", () => {
    const { layout, mask, stream, crcCheck } = setup(1);
    // 60 errors per codeword: the deep retry "decodes" to a wrong codeword, but the CRC rejects the payload.
    const { received, conf } = corrupt(stream, layout.codewords, 60);
    const res = decodeStream(layout, received, mask, conf, undefined, undefined, Infinity, crcCheck);
    expect(res.payload).toBeNull();
    expect(res.failed).toBe(layout.codewords);
    expect(res.deepRecovered).toBe(0);
    expect(res.ok.every((v) => v === 0)).toBe(true);
    // The reverted stream holds the received bytes for the failed codewords (no wrong decode leaks out).
    expect(Array.from(res.stream)).toEqual(Array.from(received));
  });

  it("does not offer the deep rung to codewords the CRC cannot see (T3 codewords 64..67)", () => {
    const { layout, mask, stream, crcCheck } = setup(3);
    const { received, conf } = corrupt(stream, layout.codewords, 45, (c) => c >= 64);
    const res = decodeStream(layout, received, mask, conf, undefined, undefined, Infinity, crcCheck);
    expect(res.payload).toBeNull();
    expect(res.failed).toBe(4);
    expect(res.deepRecovered).toBe(0);
    expect(res.ok.slice(0, 64).every((v) => v === 1)).toBe(true);
    expect(res.ok.slice(64).every((v) => v === 0)).toBe(true);
  });

  it("recovers T3 codewords 0..63 via the deep rung while the tail stays clean", () => {
    const { layout, payload, mask, stream, crcCheck } = setup(3);
    const { received, conf } = corrupt(stream, layout.codewords, 45, (c) => c < 64);
    const res = decodeStream(layout, received, mask, conf, undefined, undefined, Infinity, crcCheck);
    expect(res.failed).toBe(0);
    expect(res.deepRecovered).toBe(64);
    expect(res.payload).not.toBeNull();
    expect(Array.from(res.payload!)).toEqual(Array.from(payload));
  });
});
