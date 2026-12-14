/**
 * One camera frame, every optical format. The platform QR detector handles T0 on its own. This feeds
 * the same raw frame to the grid decoder, one inner-FEC level per frame until one accepts, then
 * locking that level. A frame no grid level accepts is offered to the T5 learned modem.
 */
import { FEC_LEVELS, type FecLevel, type GridFrameDecoder } from "@sealed/core";
import type { DecodeProgress, DecodeResult, FacetDecodeSession } from "./facet-decode";
import { nativeFormat, toRgba, type RawPixelFormat } from "./frame-convert";

/** Historical default first, then the other codec-v4 levels. */
export const FEC_PROBE_ORDER: readonly FecLevel[] = [1, 0, 2];

export interface FecProbe {
  /** Locked once a level returns a frame. Null while still searching. */
  level: FecLevel | null;
  /** Consecutive frames that produced no grid frame. */
  misses: number;
}

export interface RawCameraFrame {
  data: Uint8Array;
  width: number;
  height: number;
  bytesPerRow: number;
  format: RawPixelFormat;
}

/**
 * Pushes one raw frame at one FEC level. While unlocked, levels rotate one per frame (FEC-1, then 0, then 2)
 * so a camera frame pays for a single native scan. Locks `probe` to the level that returns bytes.
 */
export function probeNativeGrid(native: GridFrameDecoder, frame: RawCameraFrame, probe: FecProbe, apriltag: boolean): Uint8Array[] {
  const level = probe.level ?? FEC_PROBE_ORDER[probe.misses % FEC_PROBE_ORDER.length]!;
  native.setApriltag?.(apriltag && level === 1);
  native.setFec?.(level);
  const frames = native.pushRaw(frame.data, frame.width, frame.height, frame.bytesPerRow, nativeFormat(frame.format));
  if (frames.length > 0) {
    probe.level = level;
    probe.misses = 0;
    return frames;
  }
  return [];
}

function rgbaOf(frame: RawCameraFrame) {
  return toRgba(frame.data, frame.width, frame.height, frame.bytesPerRow, frame.format);
}

/**
 * Decodes one camera frame without a pre-chosen modem. One native FEC level is tried per frame;
 * without a native decoder, one FEC level is tried per frame. T5 is tried only after every grid level
 * has missed, and then every third miss — converting the frame to RGBA for the learned modem is the
 * slow path, and a QR stream should not pay it on every camera frame.
 */
export async function feedAutoFrame(
  session: FacetDecodeSession,
  native: GridFrameDecoder | null,
  frame: RawCameraFrame,
  timestampMs: number,
  probe: FecProbe,
  apriltag: boolean,
): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
  if (session.prefersLearned) return session.push(rgbaOf(frame), timestampMs);

  if (native) {
    const frames = probeNativeGrid(native, frame, probe, apriltag);
    if (frames.length > 0) {
      if (probe.level !== null) session.setFecLevel(probe.level);
      return session.pushFrameBytes(frames, timestampMs);
    }
    probe.misses++;
    if (probe.misses % FEC_PROBE_ORDER.length === 0) {
      const learned = await session.considerLearned(rgbaOf(frame), timestampMs);
      if (learned) return learned;
    }
    return session.pushFrameBytes([], timestampMs);
  }

  const level = probe.level ?? FEC_PROBE_ORDER[probe.misses % FEC_LEVELS.length]!;
  session.setFecLevel(level);
  const image = rgbaOf(frame);
  const out = await session.push(image, timestampMs);
  if (out.update.progress.framesDecoded > 0 || out.result) {
    probe.level = level;
    probe.misses = 0;
    return out;
  }
  probe.misses++;
  if (probe.misses >= FEC_PROBE_ORDER.length) {
    const learned = await session.considerLearned(image, timestampMs);
    if (learned) return learned;
  }
  return out;
}
