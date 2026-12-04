import { describe, expect, it } from "vitest";
import { randomBytes } from "../../src/crypto/primitives";
import { openEnvelope, openEnvelopeToSink, sealEnvelope, type EnvelopeInput, type ExtractSink } from "../../src/envelope/envelope";
import { Compression, SEGMENT_SIZE } from "../../src/envelope/manifest";

function pseudo(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A sink that records what it was fed, without ever joining it into a whole file. */
function recordingSink() {
  const parts: Uint8Array[] = [];
  let maxChunk = 0;
  let total = 0;
  const sink: ExtractSink = {
    onFileData: (_entry, chunk) => {
      maxChunk = Math.max(maxChunk, chunk.length);
      total += chunk.length;
      parts.push(chunk.slice());
    },
  };
  return { sink, parts, get maxChunk() { return maxChunk; }, get total() { return total; } };
}

const opts = () => ({ transferId: randomBytes(16), cek: randomBytes(32), ttlSeconds: 3600 });

describe("openEnvelopeToSink", () => {
  it("streams a multi-MB file in segment-sized pieces and returns byte-identical content", async () => {
    // video/* is incompressible, so each sealed segment holds 1 MiB of plaintext.
    const o = opts();
    const big = pseudo(5 * SEGMENT_SIZE + 123, 7);
    const inputs: EnvelopeInput[] = [
      { path: "clip.mp4", mediaType: "video/mp4", size: big.length, data: big },
      { path: "note.txt", mediaType: "text/plain", size: 5, data: new TextEncoder().encode("hello") },
    ];
    const { bytes } = await sealEnvelope(inputs, { ...o, compression: Compression.None });
    const rec = recordingSink();
    const { manifest } = await openEnvelopeToSink(bytes, o.cek, rec.sink);
    expect(manifest.files.map((f) => f.size)).toEqual([big.length, 5]);
    expect(rec.total).toBe(big.length + 5);
    expect(rec.maxChunk).toBeLessThanOrEqual(SEGMENT_SIZE);
    expect(rec.maxChunk).toBeLessThan(big.length);
    expect(sameBytes(join(rec.parts), join([big, new TextEncoder().encode("hello")]))).toBe(true);
  });

  it("returns no whole-file bytes: the result carries only the manifest", async () => {
    const o = opts();
    // Multi-segment, so no single chunk can be the whole file.
    const data = pseudo(2 * SEGMENT_SIZE + 100_000, 3);
    const { bytes } = await sealEnvelope([{ path: "clip.mp4", mediaType: "video/mp4", size: data.length, data }], { ...o, compression: Compression.None });
    const rec = recordingSink();
    const opened = await openEnvelopeToSink(bytes, o.cek, rec.sink);
    expect("files" in opened).toBe(false);
    expect(opened.manifest.files[0]?.size).toBe(data.length);
    expect(rec.maxChunk).toBeLessThanOrEqual(SEGMENT_SIZE);
    expect(rec.maxChunk).toBeLessThan(data.length);
    expect(sameBytes(join(rec.parts), data)).toBe(true);
  });

  it("matches openEnvelope byte for byte, including Deflate", async () => {
    const o = opts();
    const text = pseudo(2 * SEGMENT_SIZE + 17, 11);
    const inputs: EnvelopeInput[] = [{ path: "log.txt", mediaType: "text/plain", size: text.length, data: text }];
    const { bytes } = await sealEnvelope(inputs, { ...o, compression: Compression.Deflate });
    const whole = await openEnvelope(bytes, o.cek);
    const rec = recordingSink();
    const streamed = await openEnvelopeToSink(bytes, o.cek, rec.sink);
    expect(streamed.manifest).toEqual(whole.manifest);
    expect(sameBytes(join(rec.parts), whole.files[0]!.data)).toBe(true);
    expect(rec.maxChunk).toBeLessThan(text.length);
  });

  it("still rejects a truncated envelope", async () => {
    const o = opts();
    // Unpadded, so chopping the tail cuts into the last segment rather than the padding.
    const { bytes } = await sealEnvelope([{ path: "a.bin", mediaType: "application/octet-stream", size: 10, data: pseudo(10, 1) }], { ...o, pad: false });
    await expect(openEnvelopeToSink(bytes.subarray(0, bytes.length - 10), o.cek, recordingSink().sink)).rejects.toThrow();
  });
});
