/**
 * LDA colour demod A/B bench (Phase 1b).
 *
 * Paired comparison on identical simulated captures (same sender + channel seeds): `sealed`
 * (VAMP only) vs `lda` in `priors` mode vs `lda` in `features` mode, per tier. Reports:
 *   - frames shown until the stream completes (or FAIL after maxFrames),
 *   - frames decoded / frames seen, mean decode ms per frame (Phase 0 `measure()`),
 *   - per-cell colour accuracy of LDA vs nearest-centroid on the first data frame (LDA's own job),
 *   - whether LDA became `ready` (learned means) during the run.
 *
 * Run: `pnpm bench:demod-lda` — or bundle + node directly (see package.json scripts).
 * Simulation only: no real-phone measurement exists yet.
 */
import { FacetReceiver, TIERS, prepareBenchmarkStream, type Tier } from "../src/index";
import { cellSizeFor } from "../src/facet/render";
import { CameraChannel } from "../test/facet/channel";
import { gridLayout } from "../src/facet/layout";
import { dataPicture, encodeStream, frameMask, streamCells } from "../src/facet/grid";
import { encodeFrameHeader } from "../src/facet/header";
import { renderPicture } from "../src/facet/render";
import { anchorCalibration, defaultCalibration } from "../src/facet/calibrate";
import { observe } from "../src/facet/decode";
import { GridDetector, gridHomography, gridSizesFor } from "../src/facet/detect";
import { anchorPoints, refineHomography } from "../src/facet/refine";
import { paletteExcess } from "../src/facet/palette";
import { LdaDemod, cellCentres, ldaIdeal, ldaRefs, type DemodKind, type LdaMode } from "../src/facet/demod-lda";

const CHANNEL = { blurCells: 0.45, noise: 8, colorMix: 0.12, gamma: [0.8, 1.25] as [number, number], dropRate: 0.1, tearRate: 0.1 };
const MAX_FRAMES = 40;

async function roundtrip(tier: Tier, demod: DemodKind, ldaMode: LdaMode) {
  const { sender } = await prepareBenchmarkStream({ size: 16 * 1024, tier, seed: 100 + tier });
  const receiver = new FacetReceiver({ tiers: [tier], demod, ldaMode });
  const channel = new CameraChannel({ seed: 200 + tier, ...CHANNEL });
  const cellPx = cellSizeFor(1000, TIERS[tier].grid);
  let frames = 0;
  let decodeMs = 0;
  while (frames < MAX_FRAMES && !receiver.progress.complete) {
    const frame = sender.next();
    frames++;
    if (!channel.delivered()) continue;
    const capture = channel.capture(sender.render(frame, 1000), cellPx);
    const t = performance.now();
    receiver.push(capture.image);
    decodeMs += performance.now() - t;
  }
  const p = receiver.progress;
  const lda = receiver.ldaState(tier as 1 | 2 | 3);
  return {
    complete: p.complete,
    frames,
    decoded: p.framesDecoded,
    seen: p.framesSeen,
    decodeMs: p.framesSeen ? decodeMs / p.framesSeen : NaN,
    ready: lda?.ready ?? false,
  };
}

/** Colour accuracy of LDA vs nearest-centroid on one captured data frame (truth from the encoder). */
async function colourAccuracy(tier: Tier) {
  const layout = gridLayout(tier as 1 | 2 | 3, 2);
  const payload = Uint8Array.from({ length: layout.symbolSize }, (_, i) => (i * 37 + 11) & 0xff);
  const id = { streamId: Uint8Array.from([1, 2, 3, 4]), tier: tier as 1 | 2 | 3, type: "data" as const, sbn: 0, esi: 5 };
  const { mask } = frameMask(layout, id);
  const stream = encodeStream(layout, payload, mask)!;
  const sym = streamCells(layout, stream);
  const header = encodeFrameHeader({ tier: tier as 1 | 2 | 3, type: "data", loop: false, signed: false, streamId: id.streamId, sbn: 0, esi: 5 }, payload);
  const pic = dataPicture(layout, header, id, payload);
  const img = renderPicture(pic, layout.n, tier as 1 | 2 | 3, 1000);
  const channel = new CameraChannel({ seed: 300 + tier, ...CHANNEL });
  const cap = channel.capture(img, cellSizeFor(1000, layout.n));
  // The receiver's pre-calibration path: detect, refine, anchor calibration, observe — trying
  // every corner set like the receiver does (the first set is not always the right one).
  const det = new GridDetector();
  const sets = det.detect(cap.image);
  const luma = det.luma!;
  let h: ReturnType<typeof gridHomography> = null;
  let obs: ReturnType<typeof observe> = null;
  for (const set of sets) {
    if (!gridSizesFor(set).includes(layout.n)) continue;
    const coarse = gridHomography(set, layout.n, luma);
    if (!coarse) continue;
    const r = refineHomography(luma, coarse, anchorPoints(layout, 0.35));
    const hh = r && r.rms < 0.45 ? r.h : coarse;
    const cal = anchorCalibration(cap.image, hh, layout, defaultCalibration());
    if (!cal) continue;
    const o = observe(cap.image, hh, layout, cal, paletteExcess(tier as 1 | 2 | 3));
    if (!o) continue;
    h = hh;
    obs = o;
    break;
  }
  if (!h || !obs) return { lda: NaN, nearest: NaN, cells: 0 };
  const centres = cellCentres(obs.feat, layout.n);
  const refs = ldaRefs(obs.centroids);
  const ideal = ldaIdeal(tier as 1 | 2 | 3);
  const lda = new LdaDemod();
  const cls = lda.classify(centres, layout.n, obs.centroids, ideal);
  let ldaOk = 0;
  let nearOk = 0;
  let total = 0;
  for (let p = 0; p < layout.cellsUsed; p++) {
    const cell = layout.dataOrder[p] as number;
    const truth = (sym[p] as number) >> 4;
    total++;
    if (cls.colour[cell] === truth) ldaOk++;
    let best = 0;
    let bestD = Infinity;
    for (let k = 0; k < refs.length / 3; k++) {
      const d =
        (centres[cell * 3] as number) - (refs[k * 3] as number);
      const d1 = (centres[cell * 3 + 1] as number) - (refs[k * 3 + 1] as number);
      const d2 = (centres[cell * 3 + 2] as number) - (refs[k * 3 + 2] as number);
      const dist = d * d + d1 * d1 + d2 * d2;
      if (dist < bestD) {
        bestD = dist;
        best = k;
      }
    }
    if (best === truth) nearOk++;
  }
  return { lda: ldaOk / total, nearest: nearOk / total, cells: total };
}

for (const tier of [1, 2, 3] as Tier[]) {
  const acc = await colourAccuracy(tier);
  console.log(`T${tier} colour accuracy on one hard capture (${acc.cells} data cells): LDA ${(acc.lda * 100).toFixed(1)}% vs nearest-centroid ${(acc.nearest * 100).toFixed(1)}%`);
  for (const [demod, mode] of [["sealed", "priors"], ["lda", "priors"], ["lda", "features"]] as [DemodKind, LdaMode][]) {
    const r = await roundtrip(tier, demod, mode);
    console.log(
      `  ${demod}/${mode}: ${r.complete ? `complete in ${r.frames} frames` : `FAIL after ${r.frames} frames`}` +
        `, decoded ${r.decoded}/${r.seen}, ${r.decodeMs.toFixed(0)} ms/frame, LDA ready=${r.ready}`,
    );
  }
}
