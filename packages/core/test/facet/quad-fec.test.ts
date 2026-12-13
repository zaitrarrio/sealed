/**
 * Quad/FEC port (sealed-tauri Mono/Quad/Octal palette modes + negotiated FEC levels, codec v4):
 * header v4 encode/decode and old-receiver rejection, FEC symbol-size/codeword math, palette
 * encode/decode roundtrips, reverse-key advertisement + negotiation fallback, and JS loopback
 * sender→receiver for Mono/Quad/Octal × FEC-0/1/2.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FEC_PARITY,
  DEFAULT_SELFTEST_CONFIG,
  FacetReceiver,
  FacetSender,
  RECORD_CAP_BYTES_WEB,
  loadNativeDecoder,
  runSelfTest,
  PALETTE_MASK_ALL,
  erasureLadder,
  negotiateOptical,
  symbolSizeFor,
  type FecLevel,
  type Tier,
} from "../../src/index";
import { encodeFrameHeader, parseFrameHeader, QUAD_FEC_CODEC_VERSION } from "../../src/facet/header";
import { gridLayout } from "../../src/facet/layout";
import { decodeStream, encodeDataCells, frameMask } from "../../src/facet/grid";
import { cellsToStream } from "../../src/facet/layout";
import { paletteFor } from "../../src/facet/palette";
import { parseCode, reverseKeyCode } from "../../src/protocol/codes";
import { deterministicStreamId } from "../../src/facet/sender";
import { SoftwareAgreementKey } from "../../src/crypto/keys";

const streamId = new Uint8Array([1, 2, 3, 4]);

describe("header v4", () => {
  it("roundtrips palette tiers 6–8 with the widened tier field", () => {
    for (const tier of [6, 7, 8] as const) {
      const bytes = encodeFrameHeader(
        { tier, type: "data", loop: true, signed: false, streamId, sbn: 2, esi: 0x010203 },
        new Uint8Array(64),
        QUAD_FEC_CODEC_VERSION,
      );
      expect(bytes[0]).toBe(0xf4);
      expect(bytes[1]).toBe((tier << 4) | (2 << 2) | 2);
      const parsed = parseFrameHeader(bytes);
      expect(parsed).toMatchObject({ version: 4, tier, type: "data", loop: true, signed: false, sbn: 2, esi: 0x010203 });
    }
  });

  it("v1–v3 byte layout is unchanged and palette tiers are invalid under them", () => {
    const v2 = encodeFrameHeader({ tier: 1, type: "descriptor", loop: false, signed: true, streamId, sbn: 0, esi: 0 }, new Uint8Array(0), 2);
    expect(v2[0]).toBe(0xf2);
    expect(v2[1]).toBe((1 << 5) | (1 << 2) | 1);
    expect(() =>
      encodeFrameHeader({ tier: 7, type: "data", loop: false, signed: false, streamId, sbn: 0, esi: 0 }, new Uint8Array(0), 2),
    ).toThrow(RangeError);
  });

  it("an old (v1–v3) receiver rejects v4 by the version nibble, never misdecoding byte 1", () => {
    const v4 = encodeFrameHeader({ tier: 7, type: "data", loop: false, signed: false, streamId, sbn: 0, esi: 0 }, new Uint8Array(64), 4);
    // The old parser's version check, exactly as shipped in build ≤23:
    const oldAccepts = (b: Uint8Array) => {
      const version = (b[0] as number) & 0xf;
      return version === 1 || version === 2 || version === 3;
    };
    expect(oldAccepts(v4)).toBe(false);
    // And a v4 header relabelled v2 does not parse as a palette tier either.
    const relabelled = v4.slice();
    relabelled[0] = 0xf2;
    const parsed = parseFrameHeader(relabelled);
    expect(parsed === null || parsed.tier <= 5).toBe(true);
  });
});

describe("FEC level math", () => {
  it("symbol sizes: fixed codewords, parity 32/48/64 trades against symbol size", () => {
    const expected: Record<number, [number, number, number]> = {
      1: [7800, 7240, 6680],
      2: [8920, 8280, 7640],
      3: [15160, 14072, 12984],
      6: [1336, 1240, 1144],
      7: [4680, 4344, 4008],
      8: [7136, 6624, 6112],
    };
    for (const [tier, sizes] of Object.entries(expected)) {
      for (const fec of [0, 1, 2] as FecLevel[]) {
        expect(symbolSizeFor(Number(tier) as Tier, fec), `tier ${tier} FEC-${fec}`).toBe(sizes[fec]);
      }
    }
  });

  it("erasure budgets: guarded ladder to parity−8, deep rung at full parity", () => {
    expect(erasureLadder(FEC_PARITY[0])).toEqual([0, 8, 16, 24]);
    expect(erasureLadder(FEC_PARITY[1])).toEqual([0, 8, 16, 24, 32, 40]);
    expect(erasureLadder(FEC_PARITY[2])).toEqual([0, 8, 16, 24, 32, 40, 48, 56]);
  });

  it("palette geometry fits the grids", () => {
    for (const tier of [6, 7, 8] as const) {
      const layout = gridLayout(tier, 4, 0, 1);
      expect(layout.cellsUsed).toBeLessThanOrEqual(layout.dataOrder.length);
      expect(layout.shapeBits).toBe(0);
    }
    expect(gridLayout(6, 4).cellsUsed).toBe(12240);
    expect(gridLayout(7, 4).cellsUsed).toBe(21420);
    expect(gridLayout(8, 4).cellsUsed).toBe(21760);
  });

  it("palette colour sets avoid black on the near-black background", () => {
    expect(paletteFor(6)).toHaveLength(2);
    expect(paletteFor(7)).toHaveLength(4);
    expect(paletteFor(8)).toHaveLength(8);
    for (const tier of [6, 7, 8] as const) {
      for (const c of paletteFor(tier)) {
        expect(Math.max(c[0], c[1], c[2])).toBeGreaterThan(0x80);
      }
    }
  });
});

describe("palette stream roundtrip (cells → RS decode)", () => {
  it.each([6, 7, 8] as const)("tier %i at every FEC level", (tier) => {
    for (const fec of [0, 1, 2] as FecLevel[]) {
      const layout = gridLayout(tier, 4, 0, fec);
      const payload = new Uint8Array(layout.symbolSize);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + tier * 11 + fec) & 0xff;
      const id = { streamId, tier, type: "data" as const, sbn: 0, esi: 5 };
      const cells = encodeDataCells(layout, id, payload);
      const { mask } = frameMask(layout, id);
      const conf = new Float32Array(layout.streamBytes).fill(1);
      const out = decodeStream(layout, cellsToStream(cells, layout), mask, conf);
      expect(out.payload).toEqual(payload);
    }
  });
});

describe("negotiation", () => {
  it("reverse key advertises FEC + palette mask; absent fields stay byte-identical for old receivers", async () => {
    const key = new SoftwareAgreementKey();
    const nonce = new Uint8Array(16).fill(7);
    const plain = reverseKeyCode("https://sealed.gialabs.sh", { receiverPublicKey: key.publicKey, nonce, tier: 3, label: "phone" });
    const parsedPlain = parseCode(plain);
    expect(parsedPlain).toMatchObject({ kind: "reverse-key", fecLevel: null, paletteMask: 0 });
    const advertised = reverseKeyCode("https://sealed.gialabs.sh", {
      receiverPublicKey: key.publicKey,
      nonce,
      tier: 3,
      label: "phone",
      fecLevel: 2,
      paletteMask: PALETTE_MASK_ALL,
    });
    expect(parseCode(advertised)).toMatchObject({ kind: "reverse-key", fecLevel: 2, paletteMask: 7 });
    expect(advertised).not.toBe(plain);
  });

  it("falls back cleanly when the receiver did not advertise v4", () => {
    const old = { tier: 3, fecLevel: null, paletteMask: 0 };
    expect(negotiateOptical(7, 2, old)).toMatchObject({ tier: 3, fecLevel: 1, fallback: true });
    expect(negotiateOptical(1, 2, old)).toMatchObject({ tier: 1, fecLevel: 1, fallback: true });
    expect(negotiateOptical(1, 1, old)).toMatchObject({ tier: 1, fecLevel: 1, fallback: false });
  });

  it("uses the receiver's advertised FEC level for v4 streams", () => {
    const rk = { tier: 3, fecLevel: 2, paletteMask: PALETTE_MASK_ALL };
    expect(negotiateOptical(7, 2, rk)).toMatchObject({ tier: 7, fecLevel: 2, fallback: false });
    expect(negotiateOptical(6, 0, rk)).toMatchObject({ tier: 6, fecLevel: 2, fallback: true });
    expect(negotiateOptical(8, 2, { tier: 3, fecLevel: 2, paletteMask: 0b011 })).toMatchObject({ tier: 3, fallback: true });
  });
});

describe("JS loopback sender → receiver", () => {
  it.each([6, 7, 8] as const)(
    "tier %i × FEC-0/1/2 completes byte-identical",
    { timeout: 300_000 },
    (tier) => {
      for (const fecLevel of [0, 1, 2] as FecLevel[]) {
        const env = new Uint8Array(12_000);
        for (let i = 0; i < env.length; i++) env[i] = (i * 37 + 11) & 0xff;
        const sender = new FacetSender({
          envelope: env,
          tier,
          fecLevel,
          streamId: deterministicStreamId(3),
          descriptor: { cek: new Uint8Array(32) },
        });
        const rx = new FacetReceiver({ fecLevel });
        let frames = 0;
        while (!rx.progress.complete && frames < 200) {
          rx.push(sender.render(sender.next(), tier === 6 ? 896 : 1024));
          frames++;
        }
        expect(rx.progress.complete, `tier ${tier} FEC-${fecLevel} after ${frames} frames`).toBe(true);
        expect(rx.result()).toEqual(env);
      }
    },
  );

  it("a receiver set to the wrong FEC level does not complete a v4 stream", { timeout: 180_000 }, () => {
    const env = new Uint8Array(12_000).fill(9);
    const sender = new FacetSender({
      envelope: env,
      tier: 7,
      fecLevel: 2,
      streamId: deterministicStreamId(4),
      descriptor: { cek: new Uint8Array(32) },
    });
    const rx = new FacetReceiver({ fecLevel: 1 });
    for (let i = 0; i < 40; i++) rx.push(sender.render(sender.next(), 1024));
    expect(rx.progress.complete).toBe(false);
    expect(rx.result()).toBeNull();
  });
});

describe("native WASM self-test loopback", () => {
  const wasmPath = resolve(__dirname, "../../wasm/sealed_facet.wasm");
  it.skipIf(!existsSync(wasmPath))(
    "Mono/Quad/Octal × FEC-0/1/2 at 32 KB complete byte-identical via the native decoder",
    { timeout: 600_000 },
    async () => {
      const factory = await loadNativeDecoder(readFileSync(wasmPath));
      const report = await runSelfTest(
        { ...DEFAULT_SELFTEST_CONFIG, tiers: [6, 7, 8], fecLevels: [0, 1, 2], payloadBytes: 32 * 1024 },
        {
          recordCapBytes: RECORD_CAP_BYTES_WEB,
          yieldControl: () => Promise.resolve(),
          device: "vitest",
          makeNative: () => factory.create([1, 2, 3, 4, 6, 7, 8]),
        },
      );
      expect(report.summary).toMatchObject({ total: 9, passed: 9, failed: 0 });
      expect(report.tests.every((t) => t.verified && t.decoder === "native")).toBe(true);
    },
  );
});
