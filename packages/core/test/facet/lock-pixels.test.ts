/**
 * Dedicated mid-edge lock pixels (ADR-0025, codec v2): four 6 × 6 anchors, one at each edge midpoint, added by
 * growing the grid (T1/T2 112 → 120, T3 144 → 152) at unchanged symbol sizes.
 *
 * Covered here: capacity per tier/version (no silent overflow), mid-anchor detection on a rendered v2 frame,
 * a v1 frame decoding on the v2 receiver, a v2 frame not misdecoding under the v1 layout, and the mid-only
 * fallback when a corner is occluded.
 */
import { describe, expect, it } from "vitest";
import { RaptorQEncoder, encodeOti } from "../../src/fec/index";
import { FacetReceiver, FacetSender } from "../../src/facet/index";
import { TIERS, V1_GRID, gridVersionForSize, planStreamOti, type GridTier } from "../../src/facet/tiers";
import { CODEC_VERSION, LEGACY_CODEC_VERSION, encodeFrameHeader, headerCrcMatches, parseFrameHeader } from "../../src/facet/header";
import { encodeDescriptorPayload } from "../../src/facet/descriptor";
import { MID_CELLS, gridLayout, midCenterPoints } from "../../src/facet/layout";
import { GridDetector, gridHomography, gridSizesFor } from "../../src/facet/detect";
import { anchorCalibration, defaultCalibration } from "../../src/facet/calibrate";
import { decodeData, decodeHeaders, observe } from "../../src/facet/decode";
import { paletteExcess } from "../../src/facet/palette";
import { calibrationPicture, dataPicture } from "../../src/facet/grid";
import { cellSizeFor, renderPicture } from "../../src/facet/render";
import { project } from "../../src/facet/homography";
import type { FrameType, RgbaImage } from "../../src/facet/types";
import { CameraChannel, Rng } from "./channel";

/**
 * A codec v1 T1 stream for an envelope, rendered frame by frame (3 × calibration, 3 × descriptor, then source
 * symbols in order, then repair). The sender only emits v2 now, so the v1 interop test builds its frames from
 * the public encoder + layout pieces instead of re-rendering sender frames.
 */
class V1Stream {
  private readonly layout = gridLayout(1, 1);
  private readonly enc: RaptorQEncoder;
  private readonly descriptorPayload: Uint8Array;
  private readonly order: { sbn: number; esi: number }[] = [];
  private pos = 0;

  constructor(
    private readonly envelope: Uint8Array,
    private readonly streamId: Uint8Array,
  ) {
    const oti = planStreamOti(envelope.length, 1, TIERS[1].symbolSize);
    this.enc = new RaptorQEncoder(envelope, oti);
    this.descriptorPayload = encodeDescriptorPayload({ streamId, tier: 1, oti: encodeOti(oti) }, TIERS[1].symbolSize);
    for (let b = 0; b < this.enc.blockCount; b++) {
      for (let esi = 0; esi < this.enc.sourceSymbolCount(b); esi++) this.order.push({ sbn: b, esi });
    }
    // Two repair rounds, so a few dropped captures still complete.
    for (let r = 0; r < 2; r++) {
      for (let b = 0; b < this.enc.blockCount; b++) {
        this.order.push({ sbn: b, esi: this.enc.sourceSymbolCount(b) + r });
      }
    }
  }

  next(sizePx: number): RgbaImage {
    const p = this.pos++;
    let type: FrameType;
    let payload: Uint8Array;
    let sbn = 0;
    let esi = 0;
    if (p < 3) {
      type = "calibration";
      payload = new Uint8Array(0);
    } else if (p < 6) {
      type = "descriptor";
      payload = this.descriptorPayload;
    } else {
      type = "data";
      const s = this.order[(p - 6) % this.order.length]!;
      sbn = s.sbn;
      esi = s.esi;
      payload = this.enc.symbol(sbn, esi);
    }
    const header = encodeFrameHeader({ tier: 1, type, loop: false, signed: false, streamId: this.streamId, sbn, esi }, payload, 1);
    const pic =
      type === "calibration"
        ? calibrationPicture(this.layout, header)
        : dataPicture(this.layout, header, { streamId: this.streamId, tier: 1, type, sbn, esi }, payload);
    return renderPicture(pic, this.layout.n, 1, sizePx);
  }
}

describe("lock pixels: layout capacity (ADR-0025)", () => {
  it("v2 layouts fit the payload with spare cells; v1 layouts are unchanged", () => {
    const expectedSpare: Record<number, number> = { 1: 1692, 2: 1934, 3: 2350 };
    for (const tier of [1, 2, 3] as const) {
      const v1 = gridLayout(tier, 1);
      expect(v1.n).toBe(V1_GRID[tier]);
      expect(v1.version).toBe(1);
      expect(v1.midCenters).toEqual([]);
      expect(v1.cellsUsed).toBeLessThanOrEqual(v1.dataOrder.length);
      const v2 = gridLayout(tier, 2);
      expect(v2.n).toBe(TIERS[tier].grid);
      expect(v2.version).toBe(2);
      expect(v2.cellsUsed).toBeLessThanOrEqual(v2.dataOrder.length);
      expect(v2.dataOrder.length - v2.cellsUsed).toBe(expectedSpare[tier]);
      // Four mid anchors, 6 × 6 each, at the edge midpoints inside the header strips.
      expect(v2.midCenters).toEqual(midCenterPoints(v2.n));
      expect(MID_CELLS).toBe(6);
      const [n] = [v2.n];
      expect(v2.midCenters).toEqual([
        [n / 2, 5],
        [n - 5, n / 2],
        [n / 2, n - 5],
        [5, n / 2],
      ]);
    }
  });

  it("grid size identifies the codec version; the header carries it", () => {
    expect(gridVersionForSize(112)).toBe(1);
    expect(gridVersionForSize(144)).toBe(1);
    expect(gridVersionForSize(120)).toBe(2);
    expect(gridVersionForSize(152)).toBe(2);
    expect(gridVersionForSize(100)).toBeNull();
    expect(CODEC_VERSION).toBe(2);
    expect(LEGACY_CODEC_VERSION).toBe(1);
    const payload = new Uint8Array(16);
    const v2 = encodeFrameHeader({ tier: 1, type: "data", loop: false, signed: false, streamId: Uint8Array.from([1, 2, 3, 4]), sbn: 0, esi: 0 }, payload, 2);
    const v1 = encodeFrameHeader({ tier: 1, type: "data", loop: false, signed: false, streamId: Uint8Array.from([1, 2, 3, 4]), sbn: 0, esi: 0 }, payload, 1);
    expect(parseFrameHeader(v2)?.version).toBe(2);
    expect(parseFrameHeader(v1)?.version).toBe(1);
    expect(v2).not.toEqual(v1);
    expect(headerCrcMatches(v2, payload)).toBe(true);
    expect(headerCrcMatches(v1, payload)).toBe(true);
  });
});

describe("lock pixels: detection", () => {
  it("finds all four mid anchors on a rendered v2 frame and fits the boundary through them", { timeout: 60_000 }, () => {
    const rng = new Rng(7);
    const envelope = rng.bytes(8 * 1024);
    const sender = new FacetSender({ envelope, tier: 1, descriptor: { cek: rng.bytes(32) }, streamId: rng.bytes(4) });
    const channel = new CameraChannel({ seed: 31, width: 576, height: 576, blurCells: 0.3, maxRotationDeg: 5, dropRate: 0, scale: [0.9, 1.0] });
    let frame = sender.next();
    for (let i = 0; i < 12 && frame.type !== "data"; i++) frame = sender.next();
    expect(frame.type).toBe("data");
    const sizePx = 580;
    const cap = channel.capture(sender.render(frame, sizePx), cellSizeFor(sizePx, TIERS[1].grid)).image;
    const det = new GridDetector();
    const sets = det.detect(cap);
    expect(sets.length).toBeGreaterThan(0);
    const set = sets[0]!;
    expect(gridSizesFor(set)).toContain(120);
    expect(set.mids.filter((m) => m !== null).length).toBe(4);
    const luma = det.luma!;
    const h = gridHomography(set, 120, luma);
    expect(h).not.toBeNull();
    // Each detected mid sits on the true mid-anchor center (projected through the fitted homography).
    for (let i = 0; i < 4; i++) {
      const detected = set.mids[i]!;
      const [mx, my] = midCenterPoints(120)[i]!;
      const truth = project(h!, mx, my);
      const errCells = Math.hypot(detected[0] - truth[0], detected[1] - truth[1]) / set.unit;
      expect(errCells).toBeLessThan(1);
    }
  });

  // Stream IDs change the data pixels next to the lock anchors. These three fixtures
  // each defeated the original pair of binarization windows with camera seed 41.
  it.each([
    "5a779395",
    "9ac97297",
    "07f2ca1c",
  ])("bounds the frame from the mids alone when a corner is occluded, and still decodes (%s)", { timeout: 120_000 }, (id) => {
    const rng = new Rng(11);
    const envelope = rng.bytes(4 * 1024);
    const streamId = Uint8Array.from(Buffer.from(id, "hex"));
    const sender = new FacetSender({ envelope, tier: 1, descriptor: { cek: rng.bytes(32) }, streamId });
    const receiver = new FacetReceiver();
    const channel = new CameraChannel({ seed: 41, width: 576, height: 576, blurCells: 0.3, maxRotationDeg: 3, dropRate: 0, scale: [0.95, 1.0] });
    const sizePx = 580;
    const det = new GridDetector();
    let occludedPushed = false;
    for (let i = 0; i < 40 && !receiver.progress.complete; i++) {
      const frame = sender.next();
      const cap = channel.capture(sender.render(frame, sizePx), cellSizeFor(sizePx, TIERS[1].grid)).image;
      if (frame.type === "data" && !occludedPushed) {
        // Find the TL anchor center, then paint the 8 × 8 anchor white in the capture.
        const sets = det.detect(cap);
        expect(sets.length).toBeGreaterThan(0);
        const tl = sets[0]!.points[0]!;
        const u = sets[0]!.unit;
        const half = Math.ceil(4 * u);
        const data = cap.data;
        for (let y = Math.max(0, Math.floor(tl[1] - half)); y < Math.min(cap.height, Math.ceil(tl[1] + half)); y++) {
          for (let x = Math.max(0, Math.floor(tl[0] - half)); x < Math.min(cap.width, Math.ceil(tl[0] + half)); x++) {
            const o = (y * cap.width + x) * 4;
            data[o] = 255;
            data[o + 1] = 255;
            data[o + 2] = 255;
            data[o + 3] = 255;
          }
        }
        // Re-detection must still bound the frame — from the mids, with all four present.
        const after = det.detect(cap);
        expect(after.length).toBeGreaterThan(0);
        expect(after[0]!.mids.filter((m) => m !== null).length).toBe(4);
        expect(gridSizesFor(after[0]!)).toContain(120);
        const before = receiver.progress.framesDecoded;
        receiver.push(cap);
        expect(receiver.progress.framesDecoded).toBeGreaterThan(before);
        occludedPushed = true;
        continue;
      }
      receiver.push(cap);
    }
    expect(occludedPushed).toBe(true);
    expect(receiver.progress.complete).toBe(true);
    expect(Buffer.from(receiver.result()!)).toEqual(Buffer.from(envelope));
  });
});

describe("lock pixels: version interop", () => {
  it("a v1 frame decodes on the v2 receiver", { timeout: 120_000 }, () => {
    const rng = new Rng(13);
    const envelope = rng.bytes(4 * 1024);
    const stream = new V1Stream(envelope, rng.bytes(4));
    const receiver = new FacetReceiver();
    const channel = new CameraChannel({ seed: 51, width: 576, height: 576, blurCells: 0.3, maxRotationDeg: 5, dropRate: 0, scale: [0.9, 1.0] });
    const sizePx = 580;
    for (let i = 0; i < 60 && !receiver.progress.complete; i++) {
      const cap = channel.capture(stream.next(sizePx), cellSizeFor(sizePx, V1_GRID[1])).image;
      receiver.push(cap);
    }
    expect(receiver.progress.complete).toBe(true);
    expect(Buffer.from(receiver.result()!)).toEqual(Buffer.from(envelope));
  });

  it("a v2 frame does not misdecode under the v1 layout", { timeout: 60_000 }, () => {
    const rng = new Rng(17);
    const envelope = rng.bytes(8 * 1024);
    const sender = new FacetSender({ envelope, tier: 1, descriptor: { cek: rng.bytes(32) }, streamId: rng.bytes(4) });
    const channel = new CameraChannel({ seed: 61, width: 576, height: 576, blurCells: 0.3, maxRotationDeg: 5, dropRate: 0, scale: [0.9, 1.0] });
    let frame = sender.next();
    for (let i = 0; i < 12 && frame.type !== "data"; i++) frame = sender.next();
    const sizePx = 580;
    const cap = channel.capture(sender.render(frame, sizePx), cellSizeFor(sizePx, TIERS[1].grid)).image;
    const det = new GridDetector();
    const sets = det.detect(cap);
    expect(sets.length).toBeGreaterThan(0);
    const luma = det.luma!;
    const h = gridHomography(sets[0]!, 120, luma)!;
    // A v1 receiver samples this frame with the 112 layout. The header may still be readable (the top strip
    // is shared), but the data region sampled at the wrong rows/columns must never yield a CRC-valid payload:
    // the old receiver rejects the frame instead of silently misdecoding it.
    const layout1 = gridLayout(1, 1);
    const cal1 = anchorCalibration(cap, h, layout1, defaultCalibration());
    if (cal1) {
      const probe = observe(cap, h, layout1, cal1, paletteExcess(1));
      expect(probe).not.toBeNull();
      for (const cand of decodeHeaders(probe!)) {
        const res = decodeData(probe!, cand, null);
        expect(res.payload === null || !headerCrcMatches(cand.bytes, res.payload)).toBe(true);
      }
    } else {
      expect(cal1).toBeNull();
    }
  });
});
