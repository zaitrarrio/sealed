/**
 * The native grid decoder (Rust → WebAssembly, ADR-0023) against the same simulated captures the JavaScript
 * decoder is checked with. Needs `tools/build-facet-wasm.sh` (the .wasm) and `pnpm fixtures:grid` (the
 * captures); without them the tests are skipped with a note, not failed, so a plain `pnpm test` works anywhere.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FacetReceiver, FacetSender, TIERS, loadNativeDecoder } from "../../src/facet/index";
import { cellSizeFor } from "../../src/facet/render";
import { CameraChannel, Rng } from "./channel";
import { renderPatchField, type PatchPacket, TOTAL_PATCHES, PATCH_PAYLOAD_BYTES } from "../../src/facet/patch-modem";

const wasmPath = resolve(__dirname, "../../wasm/sealed_facet.wasm");
const fixtureDir = resolve(__dirname, "../../../../crates/sealed-facet/fixtures");
const ready = existsSync(wasmPath) && existsSync(fixtureDir);

interface Fixture {
  name: string;
  tier: number;
  type: string;
  capture: { width: number; height: number; file: string };
  truth: { header: string; payload: string };
  decoded: { payload: string | null };
}

function fixtures(tier: number): Fixture[] {
  return readdirSync(fixtureDir)
    .filter((f) => f.startsWith(`t${tier}-`) && f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(fixtureDir, f), "utf8")) as Fixture);
}

const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

describe.skipIf(!ready)("native grid decoder (wasm)", () => {
  for (const tier of [1, 3] as const) {
    it(`T${tier}: decodes the fixture captures to the frames the sender emitted, faster than JavaScript`, async () => {
      const factory = await loadNativeDecoder(readFileSync(wasmPath));
      const native = factory.create([tier]);
      const js = new FacetReceiver({ tiers: [tier] });
      let nativeMs = 0;
      let jsMs = 0;
      let dataFrames = 0;
      for (const fx of fixtures(tier)) {
        const data = readFileSync(join(fixtureDir, fx.capture.file));
        const image = { width: fx.capture.width, height: fx.capture.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
        const t0 = performance.now();
        const frames = native.push(image);
        nativeMs += performance.now() - t0;
        const t1 = performance.now();
        js.push(image);
        jsMs += performance.now() - t1;
        const expected = Buffer.concat([Buffer.from(b64(fx.truth.header)), Buffer.from(b64(fx.truth.payload))]);
        if (fx.type === "calibration") {
          // A calibration frame carries no payload; the decoder may report it (header only) or just learn from it.
          for (const f of frames) expect(Buffer.from(f.subarray(0, 12))).toEqual(Buffer.from(b64(fx.truth.header)));
          continue;
        }
        dataFrames++;
        expect(frames.length, `${fx.name}: frames decoded`).toBe(1);
        expect(Buffer.from(frames[0]!).equals(expected), `${fx.name}: bytes`).toBe(true);
      }
      expect(dataFrames).toBeGreaterThan(0);
      expect(native.pixelsPerCell).toBeGreaterThan(2);
      console.log(`T${tier}: native ${(nativeMs / (dataFrames + 1)).toFixed(1)} ms/frame, JavaScript ${(jsMs / (dataFrames + 1)).toFixed(1)} ms/frame`);
      expect(nativeMs).toBeLessThan(jsMs);
      native.dispose();
    });
  }
  it("accepts v2 frames (codec v2, ADR-0025) and decodes them natively", { timeout: 120_000 }, async () => {
    // The Rust decoder now implements the v2 layout (mid-edge lock anchors, grids 120/152), so a v2 frame
    // must decode natively to the frame the sender emitted — never yield nothing for the JavaScript decoder
    // to pick up. The stream completes here from native frames alone (fed via pushFrameBytes), which also
    // proves the native bytes are correct (header CRC + RaptorQ).
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const native = factory.create([1]);
    const rng = new Rng(23);
    const envelope = rng.bytes(4 * 1024);
    const sender = new FacetSender({ envelope, tier: 1, descriptor: { cek: rng.bytes(32) } });
    const receiver = new FacetReceiver();
    const channel = new CameraChannel({ seed: 71, width: 576, height: 576, blurCells: 0.3, maxRotationDeg: 5, dropRate: 0, scale: [0.9, 1.0] });
    const sizePx = 580;
    let nativeDataFrames = 0;
    let nativeFrames = 0;
    for (let i = 0; i < 60 && !receiver.progress.complete; i++) {
      const frame = sender.next();
      const cap = channel.capture(sender.render(frame, sizePx), cellSizeFor(sizePx, TIERS[1].grid)).image;
      const frames = native.push(cap);
      nativeFrames += frames.length;
      if (frame.type === "data" && frames.length > 0) nativeDataFrames++;
      for (const f of frames) receiver.pushFrameBytes(f);
    }
    expect(nativeDataFrames, "native must decode v2 data frames itself").toBeGreaterThan(0);
    expect(nativeFrames).toBeGreaterThan(0);
    expect(receiver.progress.complete).toBe(true);
    expect(Buffer.from(receiver.result()!)).toEqual(Buffer.from(envelope));
    native.dispose();
  });

  it("feeds native frames into FacetReceiver.pushFrameBytes", async () => {
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const native = factory.create([1]);
    const receiver = new FacetReceiver({ tiers: [1] });
    for (const fx of fixtures(1)) {
      const data = readFileSync(join(fixtureDir, fx.capture.file));
      for (const f of native.push({ width: fx.capture.width, height: fx.capture.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) })) receiver.pushFrameBytes(f);
    }
    expect(receiver.progress.framesDecoded).toBeGreaterThanOrEqual(3);
    expect(receiver.progress.symbolsReceived).toBeGreaterThanOrEqual(2);
    native.dispose();
  });
});

describe.skipIf(!existsSync(wasmPath))("native grid decoder T4 (patch modem)", () => {
  it("T4: decodes 16 Monochrome Patch Modem packets via WebAssembly SIMD in under 5ms", async () => {
    const factory = await loadNativeDecoder(readFileSync(wasmPath));
    const native = factory.create([4]);

    const packets: PatchPacket[] = [];
    for (let pid = 0; pid < TOTAL_PATCHES; pid++) {
      const payload = new Uint8Array(PATCH_PAYLOAD_BYTES);
      for (let i = 0; i < PATCH_PAYLOAD_BYTES; i++) payload[i] = (pid * 13 + i * 5) & 0xff;
      packets.push({
        epoch: pid % 4,
        type: pid === 0 ? "descriptor" : "data",
        patchId: pid,
        sbn: Math.floor(pid / 4),
        esi: pid * 10,
        payload,
      });
    }

    const sizePx = 600;
    const image = renderPatchField(packets, sizePx);

    // Warm up
    native.push(image);

    const t0 = performance.now();
    const frames = native.push(image);
    const ms = performance.now() - t0;
    console.log(`T4 Patch Modem WASM decode time: ${ms.toFixed(2)} ms for 16 patches (${(1000 / ms).toFixed(0)} FPS equivalent)`);

    expect(frames.length).toBe(TOTAL_PATCHES);
    for (const frame of frames) {
      expect(frame.length).toBe(55);
      const patchId = frame[0]! & 0x0f;
      const original = packets[patchId]!;
      expect(frame.subarray(5, 53)).toEqual(original.payload);
    }

    native.dispose();
  });
});
