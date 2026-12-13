/**
 * Phase 0 receive-path instrumentation (sealed-tauri transmission port): `FacetReceiver.measure()` reports
 * the last frame's track source, corner error, CRC failures, stage times and zero-tile streak; frame-bytes
 * pushes report what they can (RaptorQ time, CRC failures) and null for what they cannot see.
 */
import { describe, expect, it } from "vitest";
import { FacetReceiver, FacetSender, TIERS, qrFrameBytes } from "../../src/facet/index";
import { HEADER_BYTES } from "../../src/facet/header";
import { anchorCenterPoints, homographyCornerError } from "../../src/facet/detect";
import { midCenterPoints } from "../../src/facet/layout";
import { homographyFrom4, project } from "../../src/facet/homography";
import { cellSizeFor } from "../../src/facet/render";
import { CameraChannel, Rng } from "./channel";

describe("homographyCornerError", () => {
  it("matches the Rust crate on a fixed vector", () => {
    const n = 120;
    const centers = anchorCenterPoints(n);
    const dst: [number, number][] = [
      [100, 80],
      [520, 110],
      [500, 520],
      [90, 490],
    ];
    const h = homographyFrom4(centers, dst);
    if (!h) throw new Error("non-degenerate");
    const mids = midCenterPoints(n).map(([x, y]) => project(h, x, y));
    const set = { points: dst, unit: 3.5, score: 1, mids };
    expect(homographyCornerError(set, n, h)).toBeLessThan(1e-6);
    const perturbed = {
      ...set,
      mids: mids.map((m, i) => (i === 0 ? [m[0] + 2, m[1]] as [number, number] : m)),
    };
    expect(homographyCornerError(perturbed, n, h)).toBeCloseTo(Math.SQRT1_2, 9);
  });
});

describe("FacetReceiver metrics", () => {
  it("reports lock metrics on a decoded grid frame and a streak on blank frames", { timeout: 120_000 }, () => {
    const rng = new Rng(7);
    const envelope = rng.bytes(3000);
    const sender = new FacetSender({ envelope, tier: 1, descriptor: { cek: rng.bytes(32) } });
    const receiver = new FacetReceiver();
    const channel = new CameraChannel({ seed: 207, blurCells: 0.35 });
    const size = 1000;
    const cellPx = cellSizeFor(size, TIERS[1].grid);

    // Blank frames first: no anchors, nothing usable.
    const blank: { width: number; height: number; data: Uint8ClampedArray } = {
      width: 640,
      height: 480,
      data: new Uint8ClampedArray(640 * 480 * 4).fill(255),
    };
    receiver.push(blank, 0);
    receiver.push(blank, 33);
    let m = receiver.measure().metrics;
    expect(m.zeroTileStreak).toBe(2);
    expect(m.trackSource).toBeNull();
    expect(m.cornerErrorPx).toBeNull();
    expect(m.crcFailedTiles).toBeNull();
    expect(m.glareSuspectTiles).toBeNull();
    expect(m.stageTimes?.detectMs).toEqual(expect.any(Number));
    expect(m.stageTimes?.sampleMs).toBeNull();
    expect(m.stageTimes?.rsDecodeMs).toBeNull();
    expect(m.stageTimes?.raptorQMs).toBeNull();

    // Then real frames: the lock lands, the streak resets, every stage is timed. Wait for a data symbol,
    // not just the calibration frame — only a data/descriptor frame runs the RaptorQ stage.
    let t = 66;
    let gotSymbol = false;
    for (let i = 0; i < 40 && !gotSymbol; i++) {
      const frame = sender.next();
      const capture = channel.capture(sender.render(frame, size), cellPx);
      receiver.push(capture.image, t);
      t += 33;
      gotSymbol = receiver.progress.symbolsReceived > 0;
    }
    expect(gotSymbol).toBe(true);
    m = receiver.measure().metrics;
    expect(m.trackSource).toBe(0);
    expect(m.cornerErrorPx).toEqual(expect.any(Number));
    expect(Number.isFinite(m.cornerErrorPx as number)).toBe(true);
    expect(m.crcFailedTiles).toBe(0);
    expect(m.glareSuspectTiles).toBeNull();
    expect(m.zeroTileStreak).toBe(0);
    expect(m.stageTimes?.detectMs).toEqual(expect.any(Number));
    expect(m.stageTimes?.sampleMs).toEqual(expect.any(Number));
    expect(m.stageTimes?.rsDecodeMs).toEqual(expect.any(Number));
    expect(m.stageTimes?.raptorQMs).toEqual(expect.any(Number));
    const meas = receiver.measure();
    expect(meas.pixelsPerCell).toBeGreaterThan(0);
    expect(meas.captureFps).toBeGreaterThan(0);
  });

  it("counts a CRC failure on a corrupted frame-bytes push and none on a good one", () => {
    const rng = new Rng(11);
    const sender = new FacetSender({ envelope: rng.bytes(500), tier: 0, descriptor: { cek: rng.bytes(32) } });
    let bytes: Uint8Array | null = null;
    for (let i = 0; i < 64 && !bytes; i++) {
      const frame = sender.next();
      if (frame.type !== "data") continue;
      const text = sender.qrText(frame);
      if (text) bytes = qrFrameBytes(text);
    }
    expect(bytes).not.toBeNull();
    const good = bytes as Uint8Array;

    const receiver = new FacetReceiver();
    receiver.pushFrameBytes(good, 0);
    expect(receiver.progress.framesDecoded).toBe(1);
    let m = receiver.measure().metrics;
    expect(m.crcFailedTiles).toBe(0);
    // Frame-bytes pushes never see anchors: lock fields stay null, only RaptorQ is timed.
    expect(m.trackSource).toBeNull();
    expect(m.cornerErrorPx).toBeNull();
    expect(m.stageTimes?.detectMs).toBeNull();
    expect(m.stageTimes?.sampleMs).toBeNull();
    expect(m.stageTimes?.rsDecodeMs).toBeNull();
    expect(m.stageTimes?.raptorQMs).toEqual(expect.any(Number));

    const corrupt = good.slice();
    corrupt[HEADER_BYTES + 5] = (corrupt[HEADER_BYTES + 5] as number) ^ 0xff;
    const receiver2 = new FacetReceiver();
    receiver2.pushFrameBytes(corrupt, 0);
    expect(receiver2.progress.framesDecoded).toBe(0);
    m = receiver2.measure().metrics;
    expect(m.crcFailedTiles).toBe(1);
  });
});
