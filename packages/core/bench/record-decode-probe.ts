/**
 * Record-then-decode probe (Phase 3c): films a simulated T1 stream through the live meter while
 * recording every capture, then replays the recording offline — sealed demod, LDA demod, and a
 * byte-capped recording — and prints whether the offline reports match the live one.
 *
 * Run: `pnpm bench:record-decode` (needs `wasm/sealed_facet.wasm` for the native path; without it
 * the native replay is skipped and the JavaScript path still proves the match).
 *
 * Simulation only — no real-phone measurement exists yet.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BenchmarkMeter,
  FrameRecorder,
  RECORD_CAP_BYTES_NATIVE,
  TIERS,
  decodeRecording,
  formatBenchmarkReport,
  formatRecordingStats,
  loadNativeDecoder,
  prepareBenchmarkStream,
  type FacetSender,
  type GridFrameDecoder,
} from "../src/index";
import { timingChannelOptions, timingGeometry } from "./timing-bench";
import { CameraChannel } from "../test/facet/channel";
import { cellSizeFor } from "../src/facet/render";

const WASM_PATH = resolve("wasm/sealed_facet.wasm");

async function film(o: { size: number; tier: 1; seed: number; capBytes: number; useNative: boolean }): Promise<{ live: BenchmarkMeter; recorder: FrameRecorder }> {
  const spec = TIERS[o.tier];
  const geo = timingGeometry(o.tier, false);
  const tickMs = (spec.holdRefreshes60 * 1000) / 60;
  let simMs = 1000;
  const clock = { now: () => simMs, tick: () => (simMs += tickMs) };
  const meter = new BenchmarkMeter({ now: clock.now });
  if (o.useNative) {
    const factory = await loadNativeDecoder(readFileSync(WASM_PATH));
    meter.useNative(factory.create([1, 2, 3]));
  }
  const recorder = new FrameRecorder(o.capBytes);
  const { sender } = await prepareBenchmarkStream({ size: o.size, tier: o.tier, seed: o.seed });
  const facetSender = sender as FacetSender;
  const channel = new CameraChannel({ seed: o.seed * 31 + o.tier, width: geo.capW, height: geo.capH, ...timingChannelOptions("clean") });
  const cellPx = cellSizeFor(geo.renderPx, spec.grid);
  let ticks = 0;
  while (ticks < 400 && !meter.complete) {
    ticks++;
    const image = sender.render(facetSender.next(), geo.renderPx);
    if (!channel.delivered()) {
      clock.tick();
      continue;
    }
    const cap = channel.capture(image, cellPx);
    recorder.record({ data: cap.image.data as Uint8Array, width: cap.image.width, height: cap.image.height, stride: cap.image.width * 4, format: "rgba", at: clock.now() });
    meter.pushImage(cap.image);
    clock.tick();
  }
  await meter.finished();
  return { live: meter, recorder };
}

function matchLine(a: { inputs: number; validFrames: number; symbolsReceived: number; symbolsNeeded: number; fraction: number; verified: boolean | null; stage: string; elapsedMs: number; goodputBytesPerSecond: number }, b: typeof a): string {
  const fields = ["inputs", "validFrames", "symbolsReceived", "symbolsNeeded", "fraction", "verified", "stage", "elapsedMs", "goodputBytesPerSecond"] as const;
  const diffs = fields.filter((f) => a[f] !== b[f]);
  return diffs.length === 0 ? "MATCH" : `DIFFERS on ${diffs.map((f) => `${f}: live=${a[f]} offline=${b[f]}`).join(", ")}`;
}

async function main(): Promise<void> {
  const useNative = existsSync(WASM_PATH);
  if (!useNative) console.log("note: wasm/sealed_facet.wasm absent — native path skipped, JavaScript path still proves the match");
  const { live, recorder } = await film({ size: 16 * 1024, tier: 1, seed: 7, capBytes: RECORD_CAP_BYTES_NATIVE, useNative });
  const liveReport = live.report();
  console.log("— live run —");
  console.log(formatBenchmarkReport(liveReport));
  console.log(`recording: ${formatRecordingStats(recorder.stats())}`);

  let makeNative: (() => GridFrameDecoder | null) | undefined;
  if (useNative) {
    const factory = await loadNativeDecoder(readFileSync(WASM_PATH));
    makeNative = () => factory.create([1, 2, 3]);
  }
  const sealed = await decodeRecording(recorder, { makeNative });
  console.log("\n— offline replay, sealed demod —");
  console.log(formatBenchmarkReport(sealed.report));
  console.log(`live vs offline: ${matchLine(liveReport, sealed.report)}`);

  const lda = await decodeRecording(recorder, { demod: "lda", makeNative });
  console.log("\n— offline replay, LDA demod (same recording, no re-film) —");
  console.log(formatBenchmarkReport(lda.report));
  console.log(`live vs offline (LDA): ${matchLine(liveReport, lda.report)}`);

  // Byte cap, demonstrated: a 2-frame cap keeps only the tail of the same session.
  const frameBytes = 1280 * 960 * 4;
  const { recorder: capped } = await film({ size: 16 * 1024, tier: 1, seed: 7, capBytes: 2 * frameBytes, useNative });
  console.log(`\n— capped recording (2-frame cap, ${formatRecordingStats(capped.stats())}) —`);
  const cappedReplay = await decodeRecording(capped, { makeNative });
  console.log(`replayed ${cappedReplay.replayed} frames · stage ${cappedReplay.report.stage} · inputs ${cappedReplay.report.inputs}`);
}

const isMain = typeof process !== "undefined" && Boolean(process.argv[1] && (process.argv[1].endsWith("record-decode-probe.mjs") || process.argv[1].endsWith("record-decode-probe.ts") || process.argv[1].endsWith("record-decode-probe")));

if (isMain) {
  void main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
