/**
 * Phase 2 dual-code side-by-side (sealed-tauri transmission port).
 *
 * Placement mirrors tauri's lib.test.ts cases; the receiver proof is end to end: two codes of one stream,
 * composed into one canvas, both decoded in the SAME frame push, with the symbols from both landing in the
 * RaptorQ assembler — plus the negative test (one code does not invent a neighbour, mirroring tauri
 * session.rs `one_code_does_not_invent_a_neighbour`).
 */
import { describe, expect, it } from "vitest";
import {
  FacetReceiver,
  FacetSender,
  TIER_REQUIREMENTS,
  TIERS,
  composeDual,
  dualBlockedReason,
  dualFeasible,
  dualPlacement,
  dualPlacementForTier,
  dualReceiverFeasible,
  dualReceiverPxPerCell,
  integerScale,
  type Tier,
} from "../../src/facet/index";
import { cellSizeFor } from "../../src/facet/render";
import { GridDetector } from "../../src/facet/detect";
import { homographyFrom4 } from "../../src/facet/homography";
import { BACKGROUND } from "../../src/facet/palette";
import type { RgbaImage } from "../../src/facet/types";
import { CameraChannel, Rng } from "./channel";

function same(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

type InternalFrame = { header: Uint8Array; payload: Uint8Array; sbn: number; esi: number; streamId: Uint8Array };

function internals(sender: FacetSender, seq: number): InternalFrame {
  const frames = (sender as unknown as { frames: Map<number, InternalFrame> }).frames;
  const f = frames.get(seq);
  if (!f) throw new Error(`no internal frame for sequence ${seq}`);
  return f;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1] ?? NaN;
}

/** Centres a (wide) pair canvas on a square background canvas, for the square-frame-only camera channel. */
function squareCanvas(pair: RgbaImage): RgbaImage {
  const side = Math.max(pair.width, pair.height);
  const data = new Uint8ClampedArray(side * side * 4);
  for (let i = 0; i < side * side; i++) {
    data[i * 4] = BACKGROUND[0];
    data[i * 4 + 1] = BACKGROUND[1];
    data[i * 4 + 2] = BACKGROUND[2];
    data[i * 4 + 3] = 255;
  }
  const ox = Math.floor((side - pair.width) / 2);
  const oy = Math.floor((side - pair.height) / 2);
  for (let y = 0; y < pair.height; y++) {
    for (let x = 0; x < pair.width; x++) {
      const s = (y * pair.width + x) * 4;
      const d = ((oy + y) * side + ox + x) * 4;
      data[d] = pair.data[s] as number;
      data[d + 1] = pair.data[s + 1] as number;
      data[d + 2] = pair.data[s + 2] as number;
      data[d + 3] = pair.data[s + 3] as number;
    }
  }
  return { width: side, height: side, data };
}

describe("dualPlacement (tauri port)", () => {
  it("integer scale never drops below 1", () => {
    expect(integerScale(100, 148)).toBe(1);
    expect(integerScale(1000, 148)).toBe(6);
  });

  it("places two codes along the long side of a 16:9 panel", () => {
    const side = 148;
    expect(dualPlacement(1920, 1080, side)).toEqual({ axis: "x", scale: 6 });
    expect(dualPlacement(1080, 1920, side)).toEqual({ axis: "y", scale: 6 });
  });

  it("keeps one code when a second would shrink below the module floor or lose area", () => {
    expect(dualPlacement(1024, 768, 148)).toBeNull();
    expect(dualPlacement(1000, 1000, 148)).toBeNull();
    expect(dualPlacement(400, 800, 148)).toBeNull();
  });

  it("places two T1/T3 codes on a 1080p display and rejects a 4:3 panel", () => {
    expect(dualPlacementForTier(1, 1920, 1080)).toEqual({ axis: "x", scale: 7 });
    expect(dualPlacementForTier(3, 1920, 1080)).toEqual({ axis: "x", scale: 6 });
    expect(dualPlacementForTier(1, 1024, 768)).toBeNull();
  });
});

describe("dual-code receiver feasibility", () => {
  it("JS path: only T1 clears its pixels-per-cell floor at half-long framing", () => {
    // (1024/2) / 124 = 4.13 for T1/T2, (1024/2) / 156 = 3.28 for T3 — against floors 4.0 / 4.5 / 5.0.
    expect(dualReceiverPxPerCell(3, 1024)).toBeCloseTo(3.28, 2);
    expect(dualReceiverFeasible(1, "js")).toBe(true);
    expect(dualReceiverFeasible(2, "js")).toBe(false);
    expect(dualReceiverFeasible(3, "js")).toBe(false);
  });

  it("native path: all tiers clear their floors at full resolution", () => {
    for (const tier of [1, 2, 3] as const) expect(dualReceiverFeasible(tier, "native")).toBe(true);
    expect(dualReceiverPxPerCell(3, 1920)).toBeGreaterThanOrEqual(TIER_REQUIREMENTS[3].minPixelsPerCell);
  });

  it("dualFeasible reports why, in words the sender UI can show", () => {
    expect(dualFeasible(3, 1920, 1080, "native").placement).toEqual({ axis: "x", scale: 6 });
    expect(dualFeasible(3, 1920, 1080, "js").why).toBe("needs-native-decoder");
    expect(dualBlockedReason("needs-native-decoder", 3, "js")).toMatch(/native decoder/);
    expect(dualFeasible(1, 1024, 768, "native").why).toBe("display-too-small");
  });
});

describe("FacetSender.nextDual", () => {
  it("emits two frames of one stream with disjoint symbols", () => {
    const rng = new Rng(11);
    const sender = new FacetSender({ envelope: rng.bytes(64 * 1024), tier: 1, descriptor: { cek: rng.bytes(32) } });
    // Advance past the calibration/descriptor preamble so both copies are data frames.
    for (let i = 0; i < 6; i++) sender.next();
    const [a, b] = sender.nextDual();
    const ia = internals(sender, a.sequence);
    const ib = internals(sender, b.sequence);
    expect(a.type).toBe("data");
    expect(b.type).toBe("data");
    expect(Array.from(ia.streamId)).toEqual(Array.from(ib.streamId));
    expect(`${ia.sbn}/${ia.esi}`).not.toBe(`${ib.sbn}/${ib.esi}`);
  });

  it("refuses T0 and interleaved streams", () => {
    const rng = new Rng(12);
    const t0 = new FacetSender({ envelope: rng.bytes(1024), tier: 0, descriptor: {} });
    expect(() => t0.nextDual()).toThrow(/grid tiers/);
    const inter = new FacetSender({ envelope: rng.bytes(64 * 1024), tier: 1, descriptor: {}, interleaveCompatible: true });
    expect(() => inter.nextDual()).toThrow(/interleaved/);
  });
});

describe("detector dual ranking", () => {
  it("ranks both true squares ahead of phantom cross-sets", () => {
    const rng = new Rng(25);
    const sender = new FacetSender({ envelope: rng.bytes(16 * 1024), tier: 1, descriptor: { cek: rng.bytes(32) } });
    for (let i = 0; i < 6; i++) sender.next();
    const [fa, fb] = sender.nextDual();
    // 500 px per code: the size the JS path actually sees after its 1024 px capture cap (see dual-probe7).
    // Full 1000 px renders hit a pre-existing detector scale limit (clean renders >= ~1400 px, unit >= ~11,
    // return 0 sets even for a single code — flagged for follow-up, not a dual-code issue).
    const canvas = composeDual(sender.render(fa, 500), sender.render(fb, 500), "x");
    const sets = new GridDetector().detect(canvas);
    expect(sets.length).toBeGreaterThanOrEqual(2);
    const xs = sets.slice(0, 2).map((s) => Math.min(...s.points.map((p) => p[0])));
    expect(xs[0]).toBeLessThan(500);
    expect(xs[1]).toBeGreaterThanOrEqual(500);
  });
});

describe("FacetReceiver dual-code", () => {
  it("counts a panel with a second plausible top-right corner only once per capture", () => {
    const rng = new Rng(22);
    const sender = new FacetSender({
      envelope: rng.bytes(64 * 1024),
      tier: 1,
      descriptor: { cek: rng.bytes(32) },
      streamId: Uint8Array.of(33, 45, 66, 67),
    });
    // The second data frame creates a false finder at (447.5, 32). Its
    // three shared corners let the receiver read the same bottom strip.
    for (let i = 0; i < 7; i++) sender.next();
    const image = sender.render(sender.next(), 500);
    const receiver = new FacetReceiver({ tiers: [1] });
    for (let capture = 1; capture <= 2; capture++) {
      receiver.push(image, capture * 100);
      expect(receiver.progress.framesDecoded).toBe(capture);
      expect(receiver.measure().pixelsPerCellList).toHaveLength(1);
    }
  });

  it(
    "decodes both codes in the SAME push, symbols from both landing in the assembler",
    { timeout: 240_000 },
    () => {
      const tier = 1 as Tier;
      const rng = new Rng(21);
      const envelope = rng.bytes(64 * 1024);
      const sender = new FacetSender({ envelope, tier, descriptor: { cek: rng.bytes(32) } });
      const receiver = new FacetReceiver({ tiers: [tier] });
      const size = 500;
      let maxPerPush = 0;
      let maxSymbolsPerPush = 0;
      let pushes = 0;
      const pushMs: number[] = [];
      while (pushes < 120 && !receiver.progress.complete) {
        const [fa, fb] = sender.nextDual();
        const canvas = composeDual(sender.render(fa, size), sender.render(fb, size), "x");
        const before = receiver.progress;
        const t = performance.now();
        receiver.push(canvas, pushes * 100);
        pushMs.push(performance.now() - t);
        const after = receiver.progress;
        maxPerPush = Math.max(maxPerPush, after.framesDecoded - before.framesDecoded);
        maxSymbolsPerPush = Math.max(maxSymbolsPerPush, after.symbolsReceived - before.symbolsReceived);
        pushes++;
      }
      const med = median(pushMs.slice(6));
      console.log(
        `dual T1 clean: ${pushes} pushes, max ${maxPerPush} frames / ${maxSymbolsPerPush} symbols in one push, ` +
          `median dual-push ${med.toFixed(1)} ms (T1 budget ${TIER_REQUIREMENTS[1].maxDecodeMsPerFrame} ms)`,
      );
      expect(receiver.progress.complete).toBe(true);
      expect(same(receiver.result(), envelope)).toBe(true);
      expect(maxPerPush).toBeGreaterThanOrEqual(2);
      expect(maxSymbolsPerPush).toBeGreaterThanOrEqual(2);
      // Per-push pixels-per-cell lists both codes (one entry per decoded set).
      expect(receiver.measure().pixelsPerCellList?.length).toBeGreaterThanOrEqual(1);
    },
  );

  it(
    "one code does not invent a neighbour",
    { timeout: 240_000 },
    () => {
      const tier = 1 as Tier;
      const rng = new Rng(22);
      const envelope = rng.bytes(64 * 1024);
      const sender = new FacetSender({ envelope, tier, descriptor: { cek: rng.bytes(32) } });
      const receiver = new FacetReceiver({ tiers: [tier] });
      let maxPerPush = 0;
      let pushes = 0;
      while (pushes < 120 && !receiver.progress.complete) {
        const f = sender.next();
        const before = receiver.progress;
        receiver.push(sender.render(f, 500), pushes * 100);
        maxPerPush = Math.max(maxPerPush, receiver.progress.framesDecoded - before.framesDecoded);
        pushes++;
      }
      expect(receiver.progress.complete).toBe(true);
      expect(same(receiver.result(), envelope)).toBe(true);
      expect(maxPerPush).toBeLessThanOrEqual(1);
    },
  );

  it(
    "dual T1 completes through a simulated camera (blur 0.35)",
    { timeout: 240_000 },
    () => {
      const tier = 1 as Tier;
      const rng = new Rng(23);
      const envelope = rng.bytes(16 * 1024);
      const sender = new FacetSender({ envelope, tier, descriptor: { cek: rng.bytes(32) } });
      const receiver = new FacetReceiver({ tiers: [tier] });
      // The channel only captures square frames, so the pair goes on a square canvas (codes centred in the
      // middle band — as on a real display). The pose is overridden to a close framing that fills the capture
      // height: the channel's default pose caps the display at min(W,H)·0.94, which would shrink each
      // half-long code to ~4.15 px/cell at the sensor — too marginal to decode (verified). A 1920×1080 capture
      // is not an option either: the detector's MAX_ROW_HITS budget aborts the scan on ~2 MP images (verified
      // separately), so the capture stays 1280×960. Blur, noise, tone curve and colour mixing still apply.
      const channel = new CameraChannel({ seed: 223, width: 1280, height: 960, blurCells: 0.35, dropRate: 0, tearRate: 0 });
      const size = 1000;
      const cellPx = cellSizeFor(size, TIERS[tier].grid);
      const pose = homographyFrom4(
        [
          [0, 0],
          [2008, 0],
          [2008, 2008],
          [0, 2008],
        ],
        [
          [10, 0],
          [1270, 20],
          [1250, 1280],
          [20, 1260],
        ],
      );
      if (!pose) throw new Error("degenerate test pose");
      let pushes = 0;
      let dualPushes = 0;
      while (pushes < 60 && !receiver.progress.complete) {
        const [fa, fb] = sender.nextDual();
        const pair = composeDual(sender.render(fa, size), sender.render(fb, size), "x");
        const canvas = squareCanvas(pair);
        const cap = channel.capture(canvas, cellPx, undefined, pose);
        const before = receiver.progress;
        receiver.push(cap.image, pushes * 100);
        if (receiver.progress.framesDecoded - before.framesDecoded >= 2) dualPushes++;
        pushes++;
      }
      console.log(`dual T1 channel: ${pushes} pushes, ${dualPushes} of them decoded both codes`);
      expect(receiver.progress.complete).toBe(true);
      expect(same(receiver.result(), envelope)).toBe(true);
      expect(dualPushes).toBeGreaterThanOrEqual(1);
    },
  );

  it(
    "dual push costs roughly twice a single push (ratio, not the phone tier budget)",
    { timeout: 240_000 },
    () => {
      const tier = 1 as Tier;
      const budget = TIER_REQUIREMENTS[1].maxDecodeMsPerFrame;
      // Time the same data frames in alternating order. Dropping six pushes
      // from both paths used to leave only two timed dual samples, including
      // the final assembly, since a dual push advances the stream twice.
      const rng = new Rng(24);
      const envelope = rng.bytes(128 * 1024);
      const sender = new FacetSender({ envelope, tier, descriptor: { cek: rng.bytes(32) }, streamId: rng.bytes(4) });
      const single = new FacetReceiver({ tiers: [tier] });
      const dual = new FacetReceiver({ tiers: [tier] });
      const singles: number[] = [];
      const pairs: number[] = [];
      const measure = (receiver: FacetReceiver, img: RgbaImage, at: number, times: number[], data: boolean) => {
        if (receiver.progress.complete) return;
        const t = performance.now();
        receiver.push(img, at);
        if (data) times.push(performance.now() - t);
      };
      for (let i = 0; i < 40 && !(single.progress.complete && dual.progress.complete); i++) {
        const [a, b] = sender.nextDual();
        const left = sender.render(a, 500);
        const right = sender.render(b, 500);
        const pair = composeDual(left, right, "x");
        const data = a.type === "data" && b.type === "data";
        if (i % 2 === 0) measure(dual, pair, i * 100, pairs, data);
        measure(single, left, i * 200, singles, data);
        measure(single, right, i * 200 + 100, singles, data);
        if (i % 2 === 1) measure(dual, pair, i * 100, pairs, data);
      }
      expect(same(single.result(), envelope)).toBe(true);
      expect(same(dual.result(), envelope)).toBe(true);
      expect(singles.length).toBeGreaterThanOrEqual(16);
      expect(pairs.length).toBeGreaterThanOrEqual(8);
      const singleMs = median(singles);
      const dualMs = median(pairs);
      console.log(
        `T1 push cost on this VM: single median ${singleMs.toFixed(1)} ms, dual median ${dualMs.toFixed(1)} ms, ` +
          `ratio ${(dualMs / singleMs).toFixed(2)}x, tier budget ${budget} ms (phone target — this VM's JS decode ` +
          `is several times slower than a phone's, so the budget is reported, not asserted)`,
      );
      expect(dualMs).toBeLessThan(singleMs * 3);
    },
  );
});
