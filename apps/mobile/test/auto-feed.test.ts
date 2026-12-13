/**
 * FEC probe: a grid frame is only readable at the level it was sent with, and the receiver does not
 * know that level until a frame decodes. The probe tries the default first, then locks.
 */
import type { FecLevel, GridFrameDecoder } from "@sealed/core";
import { describe, expect, it } from "vitest";
import { probeNativeGrid, type FecProbe, type RawCameraFrame } from "../src/lib/auto-feed";

function frame(): RawCameraFrame {
  return { data: new Uint8Array(16), width: 2, height: 2, bytesPerRow: 8, format: "rgb-rgba-8-bit" };
}

function fakeDecoder(accepts: FecLevel): GridFrameDecoder & { tried: FecLevel[] } {
  let level: FecLevel = 1;
  const tried: FecLevel[] = [];
  return {
    tried,
    push() {
      return [];
    },
    pushRaw() {
      tried.push(level);
      return level === accepts ? [new Uint8Array([accepts])] : [];
    },
    pixelsPerCell: 0,
    setFec(next: FecLevel) {
      level = next;
    },
    dispose() {
      return undefined;
    },
  };
}

describe("probeNativeGrid", () => {
  it("locks the FEC level that returns a frame and retries only that level", () => {
    const native = fakeDecoder(2);
    const probe: FecProbe = { level: null, misses: 0 };
    const first = probeNativeGrid(native, frame(), probe, false);
    expect(Array.from(first[0]!)).toEqual([2]);
    expect(native.tried).toEqual([1, 0, 2]);
    expect(probe.level).toBe(2);

    native.tried.length = 0;
    const second = probeNativeGrid(native, frame(), probe, false);
    expect(second).toHaveLength(1);
    expect(native.tried).toEqual([2]);
  });

  it("stays unlocked when every level returns nothing", () => {
    const native = fakeDecoder(1);
    native.pushRaw = () => [];
    const probe: FecProbe = { level: null, misses: 4 };
    expect(probeNativeGrid(native, frame(), probe, false)).toEqual([]);
    expect(probe.level).toBeNull();
    expect(probe.misses).toBe(4);
  });
});
