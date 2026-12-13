// Regression: Benchmark send at 10 MB threw
//   "object needs 854 source blocks (> 255); increase symbolSize or maxSourceSymbolsPerBlock"
// on the T4/T5 patch modems (and any acoustic send > ~2–4 MB). Root cause: those transports
// fix the symbol size to the packet (48 B patch packets; 32/64 B acoustic symbols), so a
// 10 MB object at the usual 256-symbols/block cap needs 854 source blocks — and Z is an
// 8-bit field on the wire. Fix: `planOtiForLength` raises the per-block cap just enough
// that Z <= 255. The codec natively supports K up to 56403 (RFC 6330 tables); the 256 cap
// was a planner choice, not a codec or wire limit. The cap is a deterministic function of
// (length, symbolSize), so the patch/learned paths — which recompute the OTI from the
// descriptor's data length on both sides instead of carrying it — still agree exactly,
// and lengths that planned fine before plan byte-identical OTIs.
import { describe, expect, it } from "vitest";
import { RaptorQDecoder, RaptorQEncoder } from "../../src/fec";
import { planOti, planOtiForLength, sourceSymbolsPerBlockFor } from "../../src/fec/raptorq/oti";
import { crc16CcittFalse } from "../../src/facet/header";
import { PATCH_PAYLOAD_BYTES } from "../../src/facet/patch-modem";
import { PatchSender, PatchReceiver } from "../../src/facet/patch-stream";
import { LearnedTransferReceiver, LearnedTransferSender } from "../../src/facet/learned-transfer";
import { benchmarkPayload, prepareBenchmarkStream } from "../../src/facet/bench";
import { planStreamOti } from "../../src/facet/tiers";
import { sha256 } from "../../src/crypto/primitives";

const MB = 1024 * 1024;

describe("planOtiForLength: adaptive per-block cap", () => {
  it("10 MB at T=48 plans with Z <= 255 (was 854, threw)", () => {
    expect(sourceSymbolsPerBlockFor(10 * MB, 48)).toBe(857); // ceil(218454/255)
    const oti = planOtiForLength(10 * MB, 48);
    expect(oti.symbolSize).toBe(48);
    expect(oti.sourceBlocks).toBe(255);
    expect(() => planOti(10 * MB, 48, 256)).toThrow(/854 source blocks/);
  });

  it("lengths that planned fine before are byte-identical (old builds interoperate)", () => {
    for (const size of [16 * 1024, 64 * 1024, 256 * 1024, MB, 3_133_440]) {
      expect(planOtiForLength(size, 48)).toEqual(planOti(size, 48, 256));
    }
    // First length past the old limit: cap grows by exactly one, Z stays 255.
    expect(sourceSymbolsPerBlockFor(3_133_441, 48)).toBe(257);
    expect(planOtiForLength(3_133_441, 48).sourceBlocks).toBe(255);
  });

  it("acoustic symbol sizes plan at 10 MB", () => {
    expect(planOtiForLength(10 * MB, 32).sourceBlocks).toBeLessThanOrEqual(255);
    expect(planOtiForLength(10 * MB, 64).sourceBlocks).toBeLessThanOrEqual(255);
    expect(planOtiForLength(MB, 32)).toEqual(planOti(MB, 32, 256));
  });

  it("grid/T0 planning via planStreamOti: 10 MB fine, 100 MB T0 now plans too", () => {
    for (const tier of [0, 1, 2, 3] as const) {
      expect(planStreamOti(10 * MB, tier).sourceBlocks).toBeLessThanOrEqual(255);
    }
    expect(planStreamOti(10 * MB, 1)).toEqual(planOti(10 * MB, 7240, 256));
    expect(planStreamOti(100 * MB, 0, 840).sourceBlocks).toBeLessThanOrEqual(255);
  });

  it("throws only when truly out of format (F > 255 * 56403 * T)", () => {
    expect(() => sourceSymbolsPerBlockFor(255 * 56403 * 48 + 1, 48)).toThrow(/source blocks/);
  });
});

describe("Benchmark send plans at 1 MB and 10 MB on every tier", () => {
  it.each([0, 1, 2, 3, 4, 5] as const)("tier %s plans at 1 MB and 10 MB", async (tier) => {
    for (const size of [MB, 10 * MB]) {
      const s = await prepareBenchmarkStream({ size, tier });
      expect(s.size).toBe(size);
      expect(s.tier).toBe(tier);
    }
  }, 60_000);

  it("T4 at 10 MB carries a valid OTI (Z=255, T=48); T5 uses 64-byte learned symbols and still fits Z=255", async () => {
    const t4 = await prepareBenchmarkStream({ size: 10 * MB, tier: 4 });
    const t4Oti = (t4.sender as { oti: { symbolSize: number; sourceBlocks: number } }).oti;
    expect(t4Oti.symbolSize).toBe(48);
    expect(t4Oti.sourceBlocks).toBe(255);
    const t5 = await prepareBenchmarkStream({ size: 10 * MB, tier: 5 });
    const t5Oti = (t5.sender as { oti: { symbolSize: number; sourceBlocks: number } }).oti;
    expect(t5Oti.symbolSize).toBe(64);
    expect(t5Oti.sourceBlocks).toBe(255);
  }, 60_000);
});

describe("10 MB roundtrips on the previously-failing path", () => {
  it("RaptorQ codec roundtrip at 10 MB, T=48, K~=857 blocks", () => {
    const data = benchmarkPayload(0xbeef, 10 * MB);
    const oti = planOtiForLength(data.length, 48);
    const enc = new RaptorQEncoder(data, oti);
    const dec = new RaptorQDecoder(oti);
    // Feed every systematic symbol; the decoder fast-paths complete blocks.
    for (let sbn = 0; sbn < enc.blockCount; sbn++) {
      const k = enc.sourceSymbolCount(sbn);
      for (let esi = 0; esi < k; esi++) dec.add(sbn, esi, enc.symbol(sbn, esi));
    }
    expect(dec.isComplete()).toBe(true);
    const out = dec.result();
    expect(out).not.toBeNull();
    expect(out!.length).toBe(data.length);
    expect(Buffer.from(out!).equals(Buffer.from(data))).toBe(true);
  }, 180_000);

  it("PatchReceiver full packet-path roundtrip at 10 MB (T4)", () => {
    const data = benchmarkPayload(0xbeef, 10 * MB);
    const sender = new PatchSender(data, 0xbeef);
    expect(sender.oti.sourceBlocks).toBe(255);
    const rx = new PatchReceiver();
    const packet = (typeCode: number, sbn: number, esi: number, payload: Uint8Array): Uint8Array => {
      const header = new Uint8Array(5);
      header[0] = ((0 & 0x03) << 6) | ((typeCode & 0x03) << 4) | 0;
      header[1] = sbn & 0xff;
      header[2] = (esi >> 8) & 0xff;
      header[3] = esi & 0xff;
      header[4] = payload.length & 0xff;
      const crc = crc16CcittFalse(header, payload);
      const out = new Uint8Array(55);
      out.set(header, 0);
      out.set(payload, 5);
      out[53] = (crc >> 8) & 0xff;
      out[54] = crc & 0xff;
      return out;
    };
    // Descriptor first: [seed 4][dataLength 4][sha256 32][padding 8].
    const desc = new Uint8Array(PATCH_PAYLOAD_BYTES);
    const view = new DataView(desc.buffer, desc.byteOffset, 8);
    view.setUint32(0, 0xbeef, false);
    view.setUint32(4, data.length, false);
    desc.set(sha256(data), 8);
    expect(rx.pushPacketBytes(packet(1, 0, 0, desc))).toBe(true);
    expect(rx.progress.payloadBytes).toBe(data.length);
    expect(rx.progress.packetsNeeded).toBe(218454);
    // Every systematic symbol, in block order.
    for (let sbn = 0; sbn < sender.encoder.blockCount; sbn++) {
      const k = sender.encoder.sourceSymbolCount(sbn);
      for (let esi = 0; esi < k; esi++) {
        rx.pushPacketBytes(packet(0, sbn, esi, sender.encoder.symbol(sbn, esi)));
      }
    }
    expect(rx.complete).toBe(true);
    expect(rx.progress.verified).toBe(true);
    const out = rx.result();
    expect(out).not.toBeNull();
    expect(Buffer.from(out!).equals(Buffer.from(data))).toBe(true);
  }, 180_000);

  it("T5 sender/receiver agree on the 10 MB OTI", () => {
    const data = benchmarkPayload(0xbeef, 10 * MB);
    const sender = new LearnedTransferSender(data, 0xbeef);
    expect(sender.oti.symbolSize).toBe(64);
    expect(sender.oti.sourceBlocks).toBe(255);
    const rx = new LearnedTransferReceiver(data.length);
    expect(rx.progress.payloadBytes).toBe(data.length);
    expect(rx.progress.packetsNeeded).toBe(163840);
  }, 60_000);
});
