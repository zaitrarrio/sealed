/**
 * Record-then-decode diagnostic (Phase 3c): the byte-capped ring buffer, and the proof that an offline
 * replay through the same decode path reproduces the live report for the same frames.
 *
 * The loopback parts reuse the Phase 3a Timing harness (simulated camera channel over a T1 stream) and
 * run the JavaScript decoder, so they need no wasm; the native-decoder replay is skipped with a note
 * when `wasm/sealed_facet.wasm` is absent, like the other native tests.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BenchmarkMeter,
  FrameRecorder,
  RECORD_CAP_BYTES_NATIVE,
  RECORD_CAP_BYTES_WEB,
  TIERS,
  decodeRecording,
  formatRecordingStats,
  loadNativeDecoder,
  prepareBenchmarkStream,
  recordCapBytes,
  type FacetSender,
  type RgbaImage,
} from "../../src/index";
import { timingChannelOptions, timingGeometry } from "../../bench/timing-bench";
import { CameraChannel } from "./channel";
import { cellSizeFor } from "../../src/facet/render";

const wasmPath = resolve(__dirname, "../../wasm/sealed_facet.wasm");
const wasmReady = existsSync(wasmPath);

/** One simulated film run: live meter + recorder fed the same captures. Returns both reports' inputs. */
async function filmAndRecord(o: {
  size?: number;
  tier?: 1 | 2 | 3;
  channel?: "clean" | "harsh";
  seed?: number;
  rawRgb?: boolean;
  useNative?: boolean;
  capBytes?: number;
}): Promise<{
  live: ReturnType<BenchmarkMeter["report"]>;
  recorder: FrameRecorder;
  frames: number;
}> {
  const tier = o.tier ?? 1;
  const size = o.size ?? 16 * 1024;
  const seed = o.seed ?? 7;
  const spec = TIERS[tier];
  const geo = timingGeometry(tier, false);
  const tickMs = (spec.holdRefreshes60 * 1000) / 60;
  let simMs = 1000;
  const clock = { now: () => simMs, tick: () => (simMs += tickMs) };

  const meter = new BenchmarkMeter({ now: clock.now });
  if (o.useNative) {
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    meter.useNative(factory.create([1, 2, 3]));
  }
  const recorder = new FrameRecorder(o.capBytes ?? RECORD_CAP_BYTES_NATIVE);

  const { sender } = await prepareBenchmarkStream({ size, tier, seed });
  const facetSender = sender as FacetSender;
  const channel = new CameraChannel({ seed: seed * 31 + tier, width: geo.capW, height: geo.capH, ...timingChannelOptions(o.channel ?? "clean") });
  const cellPx = cellSizeFor(geo.renderPx, spec.grid);

  let ticks = 0;
  const maxTicks = 400;
  while (ticks < maxTicks && !meter.complete) {
    ticks++;
    const image = sender.render(facetSender.next(), geo.renderPx);
    if (!channel.delivered()) {
      clock.tick();
      continue;
    }
    const cap = channel.capture(image, cellPx);
    const at = clock.now();
    if (o.rawRgb) {
      // Raw camera bytes as the phone delivers them (RGB, 3 bytes/pixel), not RGBA.
      const rgb = new Uint8Array(cap.image.width * cap.image.height * 3);
      for (let p = 0, q = 0; p < cap.image.data.length; p += 4, q += 3) {
        rgb[q] = cap.image.data[p] ?? 0;
        rgb[q + 1] = cap.image.data[p + 1] ?? 0;
        rgb[q + 2] = cap.image.data[p + 2] ?? 0;
      }
      recorder.record({ data: rgb, width: cap.image.width, height: cap.image.height, stride: cap.image.width * 3, format: "rgb", at });
    } else {
      recorder.record({ data: cap.image.data as Uint8Array, width: cap.image.width, height: cap.image.height, stride: cap.image.width * 4, format: "rgba", at });
    }
    meter.pushImage(cap.image);
    clock.tick();
  }
  await meter.finished();
  const live = meter.report();
  return { live, recorder, frames: recorder.frameCount };
}

/** The fields a replay must reproduce exactly for the same frames. */
function sameRun(a: ReturnType<BenchmarkMeter["report"]>, b: ReturnType<BenchmarkMeter["report"]>): void {
  expect(b.stage).toBe(a.stage);
  expect(b.inputs).toBe(a.inputs);
  expect(b.validFrames).toBe(a.validFrames);
  expect(b.symbolsReceived).toBe(a.symbolsReceived);
  expect(b.symbolsNeeded).toBe(a.symbolsNeeded);
  expect(b.fraction).toBe(a.fraction);
  expect(b.verified).toBe(a.verified);
  expect(b.tier).toBe(a.tier);
  expect(b.elapsedMs).toBe(a.elapsedMs);
  expect(b.goodputBytesPerSecond).toBe(a.goodputBytesPerSecond);
}

describe("record caps", () => {
  it("caps are 300 MB native, 120 MB web", () => {
    expect(RECORD_CAP_BYTES_NATIVE).toBe(300 * 1024 * 1024);
    expect(RECORD_CAP_BYTES_WEB).toBe(120 * 1024 * 1024);
    expect(recordCapBytes("native")).toBe(RECORD_CAP_BYTES_NATIVE);
    expect(recordCapBytes("web")).toBe(RECORD_CAP_BYTES_WEB);
  });

  it("evicts oldest-first by bytes and never exceeds the cap", () => {
    const rec = new FrameRecorder(1000);
    // 400-byte frames: 2 fit (800), the 3rd evicts the 1st, the 4th evicts the 2nd.
    for (let i = 0; i < 4; i++) {
      const data = new Uint8Array(400).fill(i + 1);
      expect(rec.record({ data, width: 10, height: 10, stride: 40, format: "rgba", at: 1000 + i * 100 })).toBe(true);
    }
    const s = rec.stats();
    expect(s.frames).toBe(2);
    expect(s.bytesUsed).toBeLessThanOrEqual(1000);
    expect(s.evicted).toBe(2);
    expect(s.dropped).toBe(0);
    // Oldest-first: frames 3 and 4 remain, in order.
    const kept = rec.frames();
    expect(kept[0]?.data[0]).toBe(3);
    expect(kept[1]?.data[0]).toBe(4);
    expect(kept[0]?.at).toBe(1200);
  });

  it("refuses a single frame larger than the whole cap", () => {
    const rec = new FrameRecorder(1000);
    expect(rec.record({ data: new Uint8Array(1001), width: 10, height: 10, stride: 40, format: "rgba", at: 1000 })).toBe(false);
    expect(rec.stats()).toEqual({ frames: 0, bytesUsed: 0, capBytes: 1000, evicted: 0, dropped: 1 });
    // And the recorder still works afterwards.
    expect(rec.record({ data: new Uint8Array(100), width: 10, height: 10, stride: 40, format: "rgba", at: 1100 })).toBe(true);
    expect(rec.stats().frames).toBe(1);
  });

  it("copies bytes on record: the caller's buffer may be recycled", () => {
    const rec = new FrameRecorder(1000);
    const data = new Uint8Array([9, 9, 9]);
    rec.record({ data, width: 1, height: 1, stride: 4, format: "rgba", at: 1000 });
    data.fill(0);
    expect(rec.frames()[0]?.data).toEqual(new Uint8Array([9, 9, 9]));
  });

  it("clear deletes the recording and resets the counters", () => {
    const rec = new FrameRecorder(1000);
    rec.record({ data: new Uint8Array(600), width: 10, height: 10, stride: 40, format: "rgba", at: 1000 });
    rec.record({ data: new Uint8Array(600), width: 10, height: 10, stride: 40, format: "rgba", at: 1100 });
    expect(rec.stats().evicted).toBe(1);
    rec.clear();
    expect(rec.stats()).toEqual({ frames: 0, bytesUsed: 0, capBytes: 1000, evicted: 0, dropped: 0 });
    expect(rec.frames()).toEqual([]);
  });

  it("formats the storage line for the UI", () => {
    const rec = new FrameRecorder(RECORD_CAP_BYTES_NATIVE);
    rec.record({ data: new Uint8Array(1024 * 1024), width: 10, height: 10, stride: 40, format: "rgba", at: 1000 });
    expect(formatRecordingStats(rec.stats())).toBe("1 frames · 1.0 MB / 300.0 MB cap");
  });
});

describe("decodeRecording", () => {
  it("decoding an empty recording is a no-input report", async () => {
    const rec = new FrameRecorder(1024);
    const r = await decodeRecording(rec);
    expect(r.replayed).toBe(0);
    expect(r.report.stage).toBe("no-input");
    expect(r.report.inputs).toBe(0);
  });

  it("offline replay matches the live report for the same RGBA frames", async () => {
    // The JavaScript-only path never verifies a grid stream in simulation: the T5 learned receiver
    // falsely locks onto grid frames and completes its (spurious) RaptorQ decoder, ending the run
    // after a few frames (pre-existing meter routing; the phone's grid path is native). The claim
    // under test here is replay fidelity, not verification — the offline report must equal the live
    // report for the same frames, whatever stage the live run reached. The verified end-to-end
    // proof is the native-decoder test below.
    const { live, recorder } = await filmAndRecord({});
    const off = await decodeRecording(recorder);
    expect(off.replayed).toBe(recorder.frameCount);
    expect(off.replayed).toBeGreaterThan(0);
    sameRun(live, off.report);
  }, 120000);

  it("offline replay matches the live report for raw RGB camera frames", async () => {
    const { live, recorder } = await filmAndRecord({ rawRgb: true });
    const off = await decodeRecording(recorder);
    sameRun(live, off.report);
  }, 120000);

  it("a recording re-decodes identically, and with the other demod", async () => {
    if (!wasmReady) {
      console.log("note: wasm/sealed_facet.wasm absent — demod re-decode test skipped");
      return;
    }
    const { live, recorder } = await filmAndRecord({ useNative: true });
    expect(live.stage).toBe("verified");
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const first = await decodeRecording(recorder, { makeNative: () => factory.create([1, 2, 3]) });
    const second = await decodeRecording(recorder, { makeNative: () => factory.create([1, 2, 3]) });
    sameRun(first.report, second.report);
    // The A/B: same frames through the LDA demodulator, without re-filming.
    const lda = await decodeRecording(recorder, { demod: "lda", makeNative: () => factory.create([1, 2, 3]) });
    expect(lda.report.inputs).toBe(live.inputs);
    expect(lda.demod).toBe("lda");
    expect(lda.report.stage).toBe("verified");
    expect(lda.report.symbolsReceived).toBe(live.symbolsReceived);
  }, 180000);

  it("offline replay matches the live report through the native decoder", async () => {
    if (!wasmReady) {
      console.log("note: wasm/sealed_facet.wasm absent — native replay test skipped");
      return;
    }
    const { live, recorder } = await filmAndRecord({ useNative: true });
    expect(live.stage).toBe("verified");
    expect(live.decoder).toBe("native");
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const off = await decodeRecording(recorder, { makeNative: () => factory.create([1, 2, 3]) });
    expect(off.report.decoder).toBe("native");
    sameRun(live, off.report);
  }, 120000);

  it("a recording capped mid-run still replays what it kept", async () => {
    // Cap sized to hold only the last few frames: the replay sees a partial stream, never more
    // bytes than the cap, and the report says so (no-input is not the failure — the kept frames
    // simply do not complete the transfer).
    const { recorder } = await filmAndRecord({ capBytes: 3 * 1280 * 960 * 4 });
    const s = recorder.stats();
    expect(s.bytesUsed).toBeLessThanOrEqual(3 * 1280 * 960 * 4);
    expect(s.evicted).toBeGreaterThan(0);
    expect(s.frames).toBe(3);
    const off = await decodeRecording(recorder);
    expect(off.report.inputs).toBe(3);
    expect(off.report.stage).not.toBe("verified");
  }, 120000);
});
