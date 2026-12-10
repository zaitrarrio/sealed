/**
 * Frame-convert measurement probe (Phase 1b prerequisite).
 *
 * At the 1080p camera target, `toRgba` downsamples with f = ceil(longSide/1024) = 2, so the JS path
 * sees 960x540. This probe measures, on the same simulated captures:
 *   1. `toRgba` conversion time at maxSide 1024 / 1280 / 1920 (1920 = full resolution, f = 1);
 *   2. `FacetReceiver.push` decode time and success at each cap, per tier — i.e. whether a cap raise
 *      is cheaper and sufficient, or an ROI crop at native resolution is needed.
 *
 * Run: `pnpm bench:frame-convert` (esbuild bundle + node).
 */
import { FacetReceiver, TIERS, prepareBenchmarkStream, type Tier } from "../src/index";
import { cellSizeFor } from "../src/facet/render";
import { CameraChannel } from "../test/facet/channel";
import { toRgba, type RawPixelFormat } from "../../../apps/mobile/src/lib/frame-convert";

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1] ?? NaN;
}

/** Repack an RGBA capture as a BGRA raw camera buffer (what iOS VisionCamera delivers). */
function toBgraRaw(img: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }): { buf: Uint8Array; bytesPerRow: number } {
  const { width, height } = img;
  const bytesPerRow = width * 4;
  const buf = new Uint8Array(bytesPerRow * height);
  for (let i = 0; i < width * height; i++) {
    const s = i * 4;
    buf[s] = img.data[s + 2] as number;
    buf[s + 1] = img.data[s + 1] as number;
    buf[s + 2] = img.data[s] as number;
    buf[s + 3] = 255;
  }
  return { buf, bytesPerRow };
}

const FORMAT: RawPixelFormat = "rgb-bgra-8-bit";

// --- 1. Raw conversion cost on a 1920x1080 frame -----------------------------------------
{
  const { buf, bytesPerRow } = toBgraRaw({
    width: 1920,
    height: 1080,
    data: Uint8Array.from({ length: 1920 * 1080 * 4 }, (_, i) => (i * 7 + 13) & 0xff),
  });
  for (const maxSide of [1024, 1280, 1920]) {
    const ts: number[] = [];
    let out: { width: number; height: number } | null = null;
    for (let i = 0; i < 5; i++) {
      const a = performance.now();
      out = toRgba(buf, 1920, 1080, bytesPerRow, FORMAT, maxSide);
      ts.push(performance.now() - a);
    }
    console.log(`toRgba 1920x1080 maxSide=${maxSide}: ${out!.width}x${out!.height}, median ${median(ts).toFixed(1)} ms`);
  }
}

// --- 2. Receiver path per tier and cap ----------------------------------------------------
for (const tier of [1, 2, 3] as Tier[]) {
  const n = TIERS[tier].grid;
  const { sender } = await prepareBenchmarkStream({ size: 16 * 1024, tier, seed: 7 });
  const channel = new CameraChannel({ seed: 41 + tier, width: 1920, height: 1080, blurCells: 0.35, dropRate: 0, tearRate: 0 });
  const cellPx = cellSizeFor(1000, n);
  // One shared set of captures so caps are compared on identical pixels.
  const captures: { buf: Uint8Array; bytesPerRow: number; sensorCellPx: number }[] = [];
  for (let i = 0; i < 10; i++) {
    const frame = sender.next();
    const cap = channel.capture(sender.render(frame, 1000), cellPx);
    const { buf, bytesPerRow } = toBgraRaw(cap.image);
    captures.push({ buf, bytesPerRow, sensorCellPx: cap.sensorCellPx });
  }
  for (const maxSide of [1024, 1920]) {
    const receiver = new FacetReceiver({ tiers: [tier] });
    const pushMs: number[] = [];
    for (let i = 0; i < captures.length; i++) {
      const c = captures[i]!;
      const img = toRgba(c.buf, 1920, 1080, c.bytesPerRow, FORMAT, maxSide);
      const a = performance.now();
      receiver.push(img, i * 100);
      pushMs.push(performance.now() - a);
    }
    const m = receiver.measure();
    console.log(
      `T${tier} maxSide=${maxSide}: decoded ${receiver.progress.framesDecoded}/${receiver.progress.framesSeen}` +
        ` frames, decodeMsPerFrame median ${median(pushMs).toFixed(0)} ms, ` +
        `pixelsPerCell ${Number.isFinite(m.pixelsPerCell) ? m.pixelsPerCell.toFixed(2) : "n/a"} ` +
        `(sensor ${captures[0]!.sensorCellPx.toFixed(2)} px/cell at full res)`,
    );
  }
}
