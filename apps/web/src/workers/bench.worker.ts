/// <reference lib="webworker" />
/**
 * Benchmark worker: owns a BenchmarkMeter so decoding never blocks the page. Accepts either QR text read by the
 * browser's BarcodeDetector (fast path) or raw camera frames (fallback: rasterized and decoded here, newest
 * frame wins while a decode is running). Posts a report four times a second and once more after verification.
 */
import { BenchmarkMeter, loadNativeDecoder, parseFecLevel, type BenchmarkReport, type DemodKind, type FecLevel, type NativeDecoderFactory } from "@sealed/core";

import { nativeWasmUrl } from "../lib/native-wasm";

declare const self: DedicatedWorkerGlobalScope;

export type ToBenchWorker =
  | { type: "start"; tiers?: number[]; demod?: DemodKind; apriltag?: boolean; fecLevel?: FecLevel; matrix?: boolean }
  | { type: "code"; text: string }
  | { type: "frame"; frame: VideoFrame | ImageBitmap }
  | { type: "stop" };
export type FromBenchWorker = { type: "report"; report: BenchmarkReport; generation: number };

const MAX_EDGE = 800;
let meter = new BenchmarkMeter();
let running = false;
let matrixMode = false;
let generation = 0;
let nativeFactory: Promise<NativeDecoderFactory | null> | null = null;
function loadNative(): Promise<NativeDecoderFactory | null> {
  nativeFactory ??= loadNativeDecoder(fetch(nativeWasmUrl)).catch((e: unknown) => {
    console.warn("native grid decoder unavailable; using the JavaScript decoder", e);
    return null;
  });
  return nativeFactory;
}
let timer: ReturnType<typeof setInterval> | null = null;
let pending: VideoFrame | ImageBitmap | null = null;
let decoding = false;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;

function post(): void {
  self.postMessage({ type: "report", report: meter.report(), generation } satisfies FromBenchWorker);
}

function close(f: VideoFrame | ImageBitmap | null): void {
  try {
    f?.close();
  } catch {
    // already closed
  }
}

function rasterize(f: VideoFrame | ImageBitmap): ImageData | null {
  const w = "displayWidth" in f ? f.displayWidth : f.width;
  const h = "displayHeight" in f ? f.displayHeight : f.height;
  if (!w || !h) return null;
  const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  if (!canvas || canvas.width !== cw || canvas.height !== ch) {
    canvas = new OffscreenCanvas(cw, ch);
    ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
  }
  if (!ctx) return null;
  ctx.drawImage(f, 0, 0, cw, ch);
  return ctx.getImageData(0, 0, cw, ch);
}

async function drain(): Promise<void> {
  if (decoding) return;
  decoding = true;
  try {
    while (pending && running && !meter.complete) {
      const f = pending;
      pending = null;
      let img: ImageData | null = null;
      try {
        img = rasterize(f);
      } finally {
        close(f);
      }
      if (img) meter.pushImage({ width: img.width, height: img.height, data: img.data });
      // Yield so new frames and the report timer get a turn.
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    decoding = false;
  }
  if (meter.complete) await finish(meter);
}

async function finish(started: BenchmarkMeter): Promise<void> {
  await started.finished();
  if (meter !== started) return;
  if (matrixMode) {
    post();
    return;
  }
  running = false;
  if (timer) clearInterval(timer);
  timer = null;
  post();
}

self.onmessage = (ev: MessageEvent<ToBenchWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "start": {
      matrixMode = m.matrix === true;
      generation += 1;
      // The film side reads with the Settings demodulator and AprilTag experiment (same persisted settings
      // as the receive paths): the meter's JavaScript receiver takes them in the constructor, and the
      // native decoder needs the explicit setDemod/setApriltag calls after useNative, or an "LDA"/v3 run
      // would measure sealed-native with only a JavaScript fallback.
      const demod: DemodKind = m.demod === "lda" ? "lda" : "sealed";
      const apriltag = m.apriltag === true;
      // FEC is detected from the stream unless the start message pins a level. The header carries
      // the tier (including Mono/Quad/Octal) but not the FEC level; the meter probes until a frame decodes.
      const fecLevel = m.fecLevel === undefined ? undefined : parseFecLevel(m.fecLevel);
      const started = new BenchmarkMeter({ demod, apriltag, ...(fecLevel !== undefined ? { fecLevel } : {}) });
      meter = started;
      // Colour-grid, palette (Mono/Quad/Octal) and T4 through the native module when it is available (ADR-0023). T5 stays in the meter's learned receiver.
      const grid = (m.tiers ?? [0, 1, 2, 3, 4, 6, 7, 8]).filter((t) => (t >= 1 && t <= 4) || (t >= 6 && t <= 8));
      if (grid.length) {
        void loadNative().then((f) => {
          if (f && meter === started && running) {
            started.useNative(f.create(grid));
            started.setDemod(demod);
            started.setApriltag(apriltag);
          }
        });
      }
      running = true;
      close(pending);
      pending = null;
      if (timer) clearInterval(timer);
      timer = setInterval(post, 250);
      post();
      return;
    }
    case "code":
      if (!running) return;
      meter.pushCode(m.text);
      if (meter.complete) void finish(meter);
      return;
    case "frame":
      if (!running) {
        close(m.frame);
        return;
      }
      close(pending);
      pending = m.frame;
      void drain();
      return;
    case "stop":
      running = false;
      close(pending);
      pending = null;
      if (timer) clearInterval(timer);
      timer = null;
      post();
      return;
  }
};
