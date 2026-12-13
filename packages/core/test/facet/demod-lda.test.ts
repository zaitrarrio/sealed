import { describe, expect, it } from "vitest";
import { LdaDemod, cellCentres, ldaColourLogPrior, ldaIdeal, ldaRefs } from "../../src/facet/demod-lda";
import { paletteExcess } from "../../src/facet/palette";
import { meanFill } from "../../src/facet/glyphs";
import { gridLayout } from "../../src/facet/layout";
import { dataPicture, encodeStream, frameMask, streamCells } from "../../src/facet/grid";
import { encodeFrameHeader } from "../../src/facet/header";
import { renderPicture } from "../../src/facet/render";
import { cellSizeFor } from "../../src/facet/render";
import { CameraChannel } from "./channel";
import { GridDetector, gridHomography, gridSizesFor } from "../../src/facet/detect";
import { anchorPoints, refineHomography } from "../../src/facet/refine";
import { anchorCalibration, defaultCalibration } from "../../src/facet/calibrate";
import { observe } from "../../src/facet/decode";
import { FacetReceiver, prepareBenchmarkStream, TIERS, type Tier } from "../../src/facet/index";

/**
 * Phase 1b (LDA colour demod, port of tauri `demod/lda.rs`): the classifier, its
 * decision-directed learning, and the receiver-level A/B against the sealed path.
 */
describe("LdaDemod (tauri port)", () => {
  function setup() {
    // Well-separated class means in corrected-excess units (T1 palette × mean fill).
    const centroids = paletteExcess(1);
    const ideal = ldaIdeal(1);
    const n = 8;
    const centres = new Float32Array(n * n * 3);
    const labels = new Uint8Array(n * n).fill(255);
    for (let c = 0; c < n * n; c++) {
      const k = (c * 7 + 3) % 4;
      labels[c] = k;
      for (let ch = 0; ch < 3; ch++) {
        centres[c * 3 + ch] = (ideal[k * 3 + ch] as number) + (((c * 13 + ch * 29 + 5) % 11) - 5) * 0.004;
      }
    }
    return { centroids, ideal, n, centres, labels };
  }

  it("classifies clean samples exactly before any learning", () => {
    const { centroids, ideal, n, centres, labels } = setup();
    const lda = new LdaDemod();
    expect(lda.ready).toBe(false);
    const cls = lda.classify(centres, n, centroids, ideal);
    expect(Array.from(cls.colour)).toEqual(Array.from(labels));
  });

  it("learns from labels and becomes ready (Mahalanobis path still classifies)", () => {
    const { centroids, ideal, n, centres, labels } = setup();
    const lda = new LdaDemod();
    lda.learn(centres, n, labels, centroids, ideal);
    expect(lda.ready).toBe(true);
    const snap = lda.snapshot();
    expect(Array.from(snap.counts.slice(0, 4)).every((c) => c >= 4)).toBe(true);
    expect(snap.covDiag.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
    const cls = lda.classify(centres, n, centroids, ideal);
    expect(Array.from(cls.colour)).toEqual(Array.from(labels));
  });

  it("ignores unknown (255) labels", () => {
    const { centroids, ideal, n, centres } = setup();
    const lda = new LdaDemod();
    lda.learn(centres, n, new Uint8Array(n * n).fill(255), centroids, ideal);
    expect(lda.ready).toBe(false);
    expect(lda.snapshot().counts.every((c) => c === 0)).toBe(true);
  });

  it("refs are the fitted centroids × mean fill", () => {
    const centroids = paletteExcess(1);
    const refs = ldaRefs(centroids);
    const f = meanFill(4);
    expect(refs[0]).toBeCloseTo((centroids[0] as number) * f, 10);
    expect(refs.length).toBe(12);
  });

  it("colour log-prior favours the LDA colour and is flat at zero reliability", () => {
    const lp = ldaColourLogPrior(2, 0.9, 4);
    expect(lp[2]).toBeGreaterThan(lp[0] as number);
    expect(lp[2]).toBeGreaterThan(lp[1] as number);
    expect(lp[2]).toBeGreaterThan(lp[3] as number);
    const flat = ldaColourLogPrior(1, 0, 4);
    expect(Math.abs((flat[0] as number) - (flat[1] as number))).toBeLessThan(1e-6);
  });

  it("cellCentres averages the four quadrants", () => {
    const feat = new Float32Array(12);
    for (let i = 0; i < 12; i++) feat[i] = i + 1;
    const c = cellCentres(feat, 1);
    expect(c[0]).toBeCloseTo((1 + 4 + 7 + 10) / 4, 10);
    expect(c[1]).toBeCloseTo((2 + 5 + 8 + 11) / 4, 10);
    expect(c[2]).toBeCloseTo((3 + 6 + 9 + 12) / 4, 10);
  });
});

/** One captured data frame with encoder ground truth: LDA colour vs nearest-centroid colour. */
function colourAccuracy(tier: Tier, seed: number, channelOpts: { blurCells: number; noise: number; colorMix: number }) {
  const layout = gridLayout(tier as 1 | 2 | 3, 2);
  const payload = Uint8Array.from({ length: layout.symbolSize }, (_, i) => (i * 37 + 11) & 0xff);
  const id = { streamId: Uint8Array.from([1, 2, 3, 4]), tier: tier as 1 | 2 | 3, type: "data" as const, sbn: 0, esi: 5 };
  const { mask } = frameMask(layout, id);
  const stream = encodeStream(layout, payload, mask)!;
  const sym = streamCells(layout, stream);
  const header = encodeFrameHeader({ tier: tier as 1 | 2 | 3, type: "data", loop: false, signed: false, streamId: id.streamId, sbn: 0, esi: 5 }, payload);
  const pic = dataPicture(layout, header, id, payload);
  const img = renderPicture(pic, layout.n, tier as 1 | 2 | 3, 1000);
  const channel = new CameraChannel({ seed, ...channelOpts, gamma: [0.8, 1.25], dropRate: 0, tearRate: 0 });
  const cap = channel.capture(img, cellSizeFor(1000, layout.n));
  const det = new GridDetector();
  const sets = det.detect(cap.image);
  const luma = det.luma!;
  for (const set of sets) {
    if (!gridSizesFor(set).includes(layout.n)) continue;
    const coarse = gridHomography(set, layout.n, luma);
    if (!coarse) continue;
    const r = refineHomography(luma, coarse, anchorPoints(layout, 0.35));
    const h = r && r.rms < 0.45 ? r.h : coarse;
    const cal = anchorCalibration(cap.image, h, layout, defaultCalibration());
    if (!cal) continue;
    const obs = observe(cap.image, h, layout, cal, paletteExcess(tier as 1 | 2 | 3));
    if (!obs) continue;
    const centres = cellCentres(obs.feat, layout.n);
    const refs = ldaRefs(obs.centroids);
    const ideal = ldaIdeal(tier as 1 | 2 | 3);
    const cls = new LdaDemod().classify(centres, layout.n, obs.centroids, ideal);
    let ldaOk = 0;
    let nearOk = 0;
    for (let p = 0; p < layout.cellsUsed; p++) {
      const cell = layout.dataOrder[p] as number;
      const truth = (sym[p] as number) >> 4;
      if (cls.colour[cell] === truth) ldaOk++;
      let best = 0;
      let bestD = Infinity;
      for (let k = 0; k < refs.length / 3; k++) {
        const d0 = (centres[cell * 3] as number) - (refs[k * 3] as number);
        const d1 = (centres[cell * 3 + 1] as number) - (refs[k * 3 + 1] as number);
        const d2 = (centres[cell * 3 + 2] as number) - (refs[k * 3 + 2] as number);
        const dist = d0 * d0 + d1 * d1 + d2 * d2;
        if (dist < bestD) {
          bestD = dist;
          best = k;
        }
      }
      if (best === truth) nearOk++;
    }
    return { lda: ldaOk / layout.cellsUsed, nearest: nearOk / layout.cellsUsed, cells: layout.cellsUsed };
  }
  throw new Error("colourAccuracy: no usable capture");
}

describe("LDA colour accuracy on simulated captures", () => {
  // Pre-learning LDA ≡ nearest-centroid on corrected refs (its affine correction is ~identity
  // while refs ≈ ideal and its ISI weights are still zero), so the honest bar on a hard,
  // anchor-only-calibrated capture is parity — not an absolute accuracy the channel cannot give.
  // Measured Dec 9, 2026: T1 hard capture, both 71.0%.
  for (const tier of [1, 2] as Tier[]) {
    it(`T${tier}: LDA colour accuracy matches nearest-centroid (hard channel, pre-learning)`, () => {
      const acc = colourAccuracy(tier, 300 + tier, { blurCells: 0.45, noise: 8, colorMix: 0.12 });
      console.log(`T${tier} colour accuracy (hard): LDA ${(acc.lda * 100).toFixed(1)}% vs nearest ${(acc.nearest * 100).toFixed(1)}% (${acc.cells} cells)`);
      expect(acc.lda).toBeGreaterThanOrEqual(acc.nearest - 0.02);
    });
  }

  it("T1: both classifiers agree on a mild channel (per-cell colour is ISI-limited)", () => {
    const acc = colourAccuracy(1, 301, { blurCells: 0.35, noise: 6, colorMix: 0.08 });
    console.log(`T1 colour accuracy (mild): LDA ${(acc.lda * 100).toFixed(1)}% vs nearest ${(acc.nearest * 100).toFixed(1)}% (${acc.cells} cells)`);
    // Per-cell colour on raw centres is ISI-limited (neighbour bleed); the joint VAMP detector is
    // what recovers symbols. Measured Dec 9, 2026: both 83.6% on this capture.
    expect(acc.lda).toBeGreaterThan(0.8);
    expect(acc.lda).toBeGreaterThanOrEqual(acc.nearest - 0.01);
  });
});

describe("receiver A/B: sealed vs LDA (baseline channel, T1)", () => {
  it(
    "all three settings complete the stream; LDA learns (ready) along the way",
    { timeout: 300_000 },
    async () => {
      for (const [demod, mode] of [["sealed", "priors"], ["lda", "priors"], ["lda", "features"]] as const) {
        const { sender } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 1, seed: 101 });
        const receiver = new FacetReceiver({ tiers: [1], demod, ldaMode: mode });
        // Baseline channel (roundtrip.test.ts conditions): blur 0.35 is where sealed is proven
        // to complete. At blur 0.45 none of the three settings completes in 40 frames (measured
        // Dec 9, 2026) — LDA does not rescue that cliff; see bench/demod-lda-ab.ts.
        const channel = new CameraChannel({ seed: 201, blurCells: 0.35, noise: 6, colorMix: 0.08, gamma: [0.8, 1.25], dropRate: 0.1, tearRate: 0.1 });
        const cellPx = cellSizeFor(1000, TIERS[1].grid);
        let frames = 0;
        while (frames < 40 && !receiver.progress.complete) {
          const frame = sender.next();
          frames++;
          if (!channel.delivered()) continue;
          receiver.push(channel.capture(sender.render(frame, 1000), cellPx).image);
        }
        const p = receiver.progress;
        console.log(`${demod}/${mode}: complete=${p.complete} frames=${frames} decoded=${p.framesDecoded}/${p.framesSeen} LDA-ready=${receiver.ldaState(1)?.ready ?? false}`);
        expect(p.complete).toBe(true);
        if (demod === "lda") expect(receiver.ldaState(1)?.ready).toBe(true);
      }
    },
  );
});
