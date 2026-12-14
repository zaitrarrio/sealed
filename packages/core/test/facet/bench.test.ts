import { describe, expect, it } from "vitest";
import { BenchmarkMeter, benchmarkFileName, benchmarkPayload, formatBenchmarkReport, parseBenchmarkFileName, prepareBenchmarkStream } from "../../src/facet/bench";
import type { GridFrameDecoder, RgbaImage } from "../../src/facet/index";

/** A native decoder that finds nothing in any frame (Part A: the phone's native decoder missing frames). */
const blindNative: GridFrameDecoder = {
  push(_image: RgbaImage): Uint8Array[] {
    return [];
  },
  pushRaw(): Uint8Array[] {
    return [];
  },
  get pixelsPerCell(): number {
    return 0;
  },
  dispose(): void {},
};

/** A fake clock the meter reads: each detector read advances it by `stepMs`. */
function clock(stepMs: number) {
  let t = 1000;
  return { now: () => t, tick: () => (t += stepMs) };
}

describe("optical benchmark", () => {
  it("names and regenerates payloads deterministically", () => {
    expect(parseBenchmarkFileName(benchmarkFileName(42, 65536))).toEqual({ seed: 42, size: 65536 });
    expect(parseBenchmarkFileName("holiday.jpg")).toBeNull();
    expect(benchmarkPayload(7, 64)).toEqual(benchmarkPayload(7, 64));
    expect(benchmarkPayload(7, 64)).not.toEqual(benchmarkPayload(8, 64));
  });

  it("reports the stage a run reached: nothing, non-Sealed codes, receiving, verified", async () => {
    const c = clock(100);
    const meter = new BenchmarkMeter(c.now);
    expect(meter.report().stage).toBe("no-input");
    meter.pushCode("https://example.com/menu");
    c.tick();
    expect(meter.report().stage).toBe("no-sealed-frames");

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 0, seed: 1234 });
    for (let i = 0; i < 400 && !meter.complete; i++) {
      const text = sender.qrText(sender.next());
      if (text && i % 4 !== 1) meter.pushCode(text); // 25% of frames missed
      c.tick();
      if (i === 3) expect(meter.report().stage).toBe("receiving");
    }
    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.tier).toBe(0);
    expect(r.goodputBytesPerSecond).toBeGreaterThan(0);
    expect(r.timeToFirstFrameMs).toBe(100);
    expect(formatBenchmarkReport(r)).toContain("verified        yes");
  });

  it("streams and verifies Tier 4 Monochrome Patch Modem through BenchmarkMeter", async () => {
    const c = clock(33); // ~30 fps
    const meter = new BenchmarkMeter(c.now);

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 4, seed: 9999 });
    expect(sender.tier).toBe(4);

    for (let i = 0; i < 400 && !meter.complete; i++) {
      const frame = sender.next();
      const img = sender.render(frame, 560);
      meter.pushImage(img);
      c.tick();
      if (i === 1) {
        const rep = meter.report();
        expect(rep.stage).toBe("receiving");
        expect(rep.tier).toBe(4);
      }
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.tier).toBe(4);
    expect(r.goodputBytesPerSecond).toBeGreaterThan(0);
    expect(r.verdict).toContain("Monochrome Patch Modem");
  });

  it("feeds raw BGRA camera buffers through pushRaw to lock and decode Tier 4", async () => {
    const c = clock(33);
    const meter = new BenchmarkMeter(c.now);

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 4, seed: 777 });

    for (let i = 0; i < 400 && !meter.complete; i++) {
      const frame = sender.next();
      const img = sender.render(frame, 560);

      // Simulate an iOS VisionCamera frame: BGRA 8-bit with row padding
      const stride = img.width * 4 + 64; // stride > width * 4
      const bgra = new Uint8Array(stride * img.height);
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          const srcIdx = (y * img.width + x) * 4;
          const dstIdx = y * stride + x * 4;
          bgra[dstIdx] = img.data[srcIdx + 2] as number; // B
          bgra[dstIdx + 1] = img.data[srcIdx + 1] as number; // G
          bgra[dstIdx + 2] = img.data[srcIdx] as number; // R
          bgra[dstIdx + 3] = 255;
        }
      }

      meter.pushRaw(bgra, img.width, img.height, stride, "bgra");
      c.tick();
      if (i === 1) {
        const rep = meter.report();
        expect(rep.stage).toBe("receiving");
        expect(rep.tier).toBe(4);
      }
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.tier).toBe(4);
  });

  it("pushRaw falls back to the JavaScript grid decoder when native returns no frames (Part A)", { timeout: 240_000 }, async () => {
    // Regression: before the fix, pushRaw dropped every frame the native decoder missed — including the
    // rare calibration (1/64) and descriptor (1/32) frames — so the meter could sit at valid frames > 0
    // with symbols 0/0 and goodput 0 indefinitely. With a blind native decoder the JavaScript fallback
    // must carry the run to verified on its own.
    const c = clock(100);
    const meter = new BenchmarkMeter(c.now);
    meter.useNative(blindNative);

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 1, seed: 4242 });
    for (let i = 0; i < 120 && !meter.complete; i++) {
      const frame = sender.next();
      const img = sender.render(frame, 768);
      meter.pushRaw(img.data as Uint8Array, img.width, img.height, img.width * 4, "rgba");
      c.tick();
      if (i === 5) expect(meter.report().symbolsNeeded).toBeGreaterThan(0);
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.tier).toBe(1);
    expect(r.goodputBytesPerSecond).toBeGreaterThan(0);
  });

  it("streams and verifies Tier 5 Learned Optical Modem through BenchmarkMeter", async () => {
    const c = clock(33);
    const meter = new BenchmarkMeter(c.now);

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 5, seed: 5555 });
    expect(sender.tier).toBe(5);

    for (let i = 0; i < 400 && !meter.complete; i++) {
      const frame = sender.next();
      const img = sender.render(frame, 560);
      meter.pushImage(img);
      c.tick();
      if (i === 1) {
        const rep = meter.report();
        expect(rep.stage).toBe("receiving");
        expect(rep.tier).toBe(5);
      }
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.tier).toBe(5);
    expect(r.goodputBytesPerSecond).toBeGreaterThan(0);
    expect(r.verdict).toContain("Learned Optical Modem");
    expect(r.decoder).toBe("javascript");
  });

  it("decodes T5 while the native grid decoder is attached and returns no frame", async () => {
    const c = clock(33);
    const meter = new BenchmarkMeter(c.now);
    meter.useNative({
      push: () => [],
      pushRaw: () => [],
      pixelsPerCell: 0,
      dispose() {},
    });

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 5, seed: 5555 });
    for (let i = 0; i < 400 && !meter.complete; i++) {
      const frame = sender.next();
      meter.pushImage(sender.render(frame, 560));
      c.tick();
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.tier).toBe(5);
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.decoder).toBe("javascript");
  });

  it("decodes T5 from raw camera frames while the native grid decoder is attached", async () => {
    const c = clock(33);
    const meter = new BenchmarkMeter(c.now);
    meter.useNative({
      push: () => [],
      pushRaw: () => [],
      pixelsPerCell: 0,
      dispose() {},
    });

    const { sender, size } = await prepareBenchmarkStream({ size: 16 * 1024, tier: 5, seed: 4242 });
    for (let i = 0; i < 400 && !meter.complete; i++) {
      const img = sender.render(sender.next(), 560);
      const stride = img.width * 4 + 64;
      const bgra = new Uint8Array(stride * img.height);
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          const src = (y * img.width + x) * 4;
          const dst = y * stride + x * 4;
          bgra[dst] = img.data[src + 2] as number;
          bgra[dst + 1] = img.data[src + 1] as number;
          bgra[dst + 2] = img.data[src] as number;
          bgra[dst + 3] = 255;
        }
      }
      meter.pushRaw(bgra, img.width, img.height, stride, "bgra");
      c.tick();
    }

    expect(meter.complete).toBe(true);
    await meter.finished();
    const r = meter.report();
    expect(r.stage).toBe("verified");
    expect(r.tier).toBe(5);
    expect(r.verified).toBe(true);
    expect(r.payloadBytes).toBe(size);
    expect(r.decoder).toBe("javascript");
  });

  it("detects the inner FEC level from the grid frames that decode", () => {
    let level: 0 | 1 | 2 = 1;
    const tried: number[] = [];
    const meter = new BenchmarkMeter();
    meter.useNative({
      push() {
        tried.push(level);
        return level === 2 ? [new Uint8Array(80)] : [];
      },
      pushRaw: () => [],
      setFec(next: 0 | 1 | 2) {
        level = next;
      },
      pixelsPerCell: 8,
      dispose() {},
    });
    const image = { width: 2, height: 2, data: new Uint8Array(16) };
    meter.pushImage(image);
    expect(tried).toEqual([1]);
    meter.pushImage(image);
    expect(tried).toEqual([1, 0]);
    meter.pushImage(image);
    expect(tried).toEqual([1, 0, 2]);
    expect(meter.fecLevel).toBe(2);
    tried.length = 0;
    meter.pushImage(image);
    expect(tried).toEqual([2]);
  });

  it("does not lock FEC on a T4 patch packet", () => {
    let level: 0 | 1 | 2 = 1;
    let calls = 0;
    const tried: number[] = [];
    const meter = new BenchmarkMeter();
    meter.useNative({
      push() {
        tried.push(level);
        calls += 1;
        if (level === 1 && calls === 1) return [new Uint8Array(55)];
        return [];
      },
      pushRaw: () => [],
      setFec(next: 0 | 1 | 2) {
        level = next;
      },
      pixelsPerCell: 8,
      dispose() {},
    });
    const image = { width: 2, height: 2, data: new Uint8Array(16) };
    meter.pushImage(image);
    expect(tried).toEqual([1]);
    expect(meter.fecLevel).toBe(1);
    tried.length = 0;
    meter.pushImage(image);
    expect(tried).toEqual([1]);
    expect(meter.fecLevel).toBe(1);
  });

  it("keeps a pinned FEC level instead of probing", () => {
    let level: 0 | 1 | 2 = 1;
    const tried: number[] = [];
    const meter = new BenchmarkMeter({ fecLevel: 0 });
    meter.useNative({
      push() {
        tried.push(level);
        return [];
      },
      pushRaw: () => [],
      setFec(next: 0 | 1 | 2) {
        level = next;
      },
      pixelsPerCell: 0,
      dispose() {},
    });
    const image = { width: 2, height: 2, data: new Uint8Array(16) };
    meter.pushImage(image);
    meter.pushImage(image);
    expect(tried).toEqual([0, 0]);
    expect(meter.fecLevel).toBe(0);
  });

  it("rotates FEC levels on the JavaScript path until a grid frame decodes", () => {
    const meter = new BenchmarkMeter();
    const image = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4) };
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) {
      meter.pushImage(image);
      seen.push(meter.fecLevel);
    }
    expect(seen).toEqual([1, 0, 2]);
    const pinned = new BenchmarkMeter({ fecLevel: 2 });
    pinned.pushImage(image);
    pinned.pushImage(image);
    expect(pinned.fecLevel).toBe(2);
  });
});
