/**
 * The pixel-path fallback (`pushRawFrame`): native first, JavaScript pixel decode only when native returns
 * no frames for a frame — never double-processing a frame native already decoded, and converting the raw
 * frame (BGRA on iOS, RGB on Android) to RGBA correctly on the fallback leg.
 */
import { SoftwareSigningKey, prepareBroadcastStream, randomBytes, utf8, type GridFrameDecoder, type RgbaImage } from "@sealed/core";
import { describe, expect, it, vi } from "vitest";
import { FacetDecodeSession, type DecodeResult } from "../src/lib/facet-decode";
import { pushRawFrame, type RawFrameInput } from "../src/lib/pixel-fallback";

function stubSession() {
  return {
    push: vi.fn(async (_image: RgbaImage, _at: number) => ({ update: { progress: { framesDecoded: 0 } } })),
    pushFrameBytes: vi.fn(async (_frames: Uint8Array[], _at: number) => ({ update: { progress: { framesDecoded: 0 } } })),
  };
}

function stubNative(frames: Uint8Array[]): GridFrameDecoder & { pushRaw: ReturnType<typeof vi.fn> } {
  return {
    push: vi.fn(() => []),
    pushRaw: vi.fn(() => frames),
    pixelsPerCell: 0,
    dispose: vi.fn(),
  } as unknown as GridFrameDecoder & { pushRaw: ReturnType<typeof vi.fn> };
}

/** 2 × 2 BGRA frame: red, green, blue, white — row-padded, as an iOS camera would deliver it. */
function bgraFrame(): RawFrameInput {
  const w = 2;
  const h = 2;
  const stride = w * 4 + 8;
  const data = new Uint8Array(stride * h);
  const px: [number, number, number, number][] = [
    [0, 0, 255, 255], // red
    [0, 255, 0, 255], // green
    [255, 0, 0, 255], // blue
    [255, 255, 255, 255], // white
  ];
  for (let i = 0; i < 4; i++) data.set(px[i]!, (i % 2) * 4 + Math.floor(i / 2) * stride);
  return { data, width: w, height: h, bytesPerRow: stride, format: "rgb-bgra-8-bit" };
}

describe("pushRawFrame fallback", () => {
  it("native success means no JavaScript work: the frame is not converted or pushed as pixels", async () => {
    const session = stubSession();
    const native = stubNative([new Uint8Array([1, 2, 3])]);
    // A frame whose conversion would throw (bytesPerRow too small) — the JS leg must never run.
    const bad: RawFrameInput = { data: new Uint8Array(8), width: 2, height: 2, bytesPerRow: 4, format: "rgb-bgra-8-bit" };
    await pushRawFrame(session as unknown as FacetDecodeSession, native, bad, 0);
    expect(native.pushRaw).toHaveBeenCalledTimes(1);
    expect(native.pushRaw).toHaveBeenCalledWith(bad.data, 2, 2, 4, "bgra");
    expect(session.pushFrameBytes).toHaveBeenCalledTimes(1);
    expect(session.pushFrameBytes).toHaveBeenCalledWith([new Uint8Array([1, 2, 3])], 0);
    expect(session.push).not.toHaveBeenCalled();
  });

  it("native returning no frames falls back to the JavaScript pixel decode, BGRA → RGBA", async () => {
    const session = stubSession();
    const native = stubNative([]);
    const frame = bgraFrame();
    await pushRawFrame(session as unknown as FacetDecodeSession, native, frame, 42);
    expect(session.pushFrameBytes).not.toHaveBeenCalled();
    expect(session.push).toHaveBeenCalledTimes(1);
    const image = session.push.mock.calls[0]![0];
    expect(image.width).toBe(2);
    expect(image.height).toBe(2);
    // Red, green, blue, white — channels swapped back from BGRA, alpha filled.
    expect(Array.from(image.data)).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
    ]);
    expect(session.push).toHaveBeenCalledWith(expect.anything(), 42);
  });

  it("no native decoder goes straight to the JavaScript pixel decode", async () => {
    const session = stubSession();
    await pushRawFrame(session as unknown as FacetDecodeSession, null, bgraFrame(), 7);
    expect(session.pushFrameBytes).not.toHaveBeenCalled();
    expect(session.push).toHaveBeenCalledTimes(1);
  });

  it("RGB (3-byte) frames convert with alpha filled", async () => {
    const session = stubSession();
    const frame: RawFrameInput = {
      data: new Uint8Array([255, 0, 0, 0, 255, 0]),
      width: 2,
      height: 1,
      bytesPerRow: 6,
      format: "rgb-rgb-8-bit",
    };
    await pushRawFrame(session as unknown as FacetDecodeSession, stubNative([]), frame, 0);
    const image = session.push.mock.calls[0]![0];
    expect(Array.from(image.data)).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
  });
});

/** RGBA frame → 2× upscaled BGRA with 64 bytes of row padding, as a camera would hand it over. */
function asCameraBgra(img: RgbaImage): { buf: Uint8Array; w: number; h: number; stride: number } {
  const w = img.width * 2;
  const h = img.height * 2;
  const stride = w * 4 + 64;
  const buf = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const s = ((y >> 1) * img.width + (x >> 1)) * 4;
      const d = y * stride + x * 4;
      buf[d] = img.data[s + 2] as number;
      buf[d + 1] = img.data[s + 1] as number;
      buf[d + 2] = img.data[s] as number;
      buf[d + 3] = 255;
    }
  return { buf, w, h, stride };
}

describe("pushRawFrame with a real session", () => {
  it("Broadcast: a stream completes through the JavaScript fallback when native declines every frame", { timeout: 240_000 }, async () => {
    const signing = new SoftwareSigningKey();
    const { sender } = await prepareBroadcastStream({
      files: [{ path: "notes.txt", mediaType: "text/plain", size: 11, data: utf8("hello world") }],
      tier: 1,
      publisher: { signing, fingerprint: randomBytes(32), label: "Library" },
    });
    const session = new FacetDecodeSession({ mode: "broadcast" });
    const native = stubNative([]); // declines every frame, like a v1-only binary on a v2 stream
    let result: DecodeResult | undefined;
    for (let i = 0; i < 120 && !result; i++) {
      const cam = asCameraBgra(sender.render(sender.next(), 960));
      const r = await pushRawFrame(session, native, { data: cam.buf, width: cam.w, height: cam.h, bytesPerRow: cam.stride, format: "rgb-bgra-8-bit" }, i * 33);
      result = r.result;
    }
    expect(result).toBeDefined();
    expect(result!.mode).toBe("broadcast");
    expect(new TextDecoder().decode(result!.files[0]!.data)).toBe("hello world");
    // Every frame went through the JS leg (native declined all of them) — the session still decoded frames.
    expect(native.pushRaw).toHaveBeenCalled();
  });
});
