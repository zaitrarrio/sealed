/**
 * Raw-frame fallback for the pixel path (ADR-0025 follow-up).
 *
 * PixelCamera delivers each frame exactly once, raw, when `onRaw` is set — `onImage` is not called then — so
 * the fallback lives here, in the `onRaw` handler, not in PixelCamera. For each frame:
 *
 *   1. the native grid decoder gets the raw frame first (BGRA on iOS, RGBA/RGB on Android; no JavaScript
 *      pixel conversion on the native-fast path);
 *   2. only when native returns no frames is the same frame converted to RGBA (`toRgba`, which also
 *      box-downsamples to ≤ 1024 px on the long side, exactly as the no-native path does) and fed to the
 *      JavaScript decoder via `FacetDecodeSession.push` — mirroring the web worker's
 *      `frames.length > 0 ? native : JS` fallback (`apps/web/src/workers/facet-decode.worker.ts`).
 *
 * A frame native already decoded is never double-processed: the JS path runs only on an empty native result
 * (and `pushFrameBytes([])` is not called either, so the frame is counted exactly once, by whichever path
 * handled it). The QR-code (`onCode`) path is untouched.
 */
import type { GridFrameDecoder } from "@sealed/core";
import { nativeFormat, toRgba, type RawPixelFormat } from "./frame-convert";
import type { DecodeProgress, DecodeResult, FacetDecodeSession } from "./facet-decode";

export interface RawFrameInput {
  data: Uint8Array;
  width: number;
  height: number;
  bytesPerRow: number;
  format: RawPixelFormat;
}

/**
 * Feeds one raw camera frame to a decode session: native first, JavaScript pixel decode as the fallback
 * when native returns no frames for it. Returns the session's progress (and result, once complete).
 */
export function pushRawFrame(
  session: FacetDecodeSession,
  native: GridFrameDecoder | null,
  frame: RawFrameInput,
  timestampMs: number,
): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
  const frames = native
    ? native.pushRaw(frame.data, frame.width, frame.height, frame.bytesPerRow, nativeFormat(frame.format))
    : [];
  if (frames.length > 0) return session.pushFrameBytes(frames, timestampMs);
  return session.push(
    toRgba(frame.data, frame.width, frame.height, frame.bytesPerRow, frame.format),
    timestampMs,
  );
}
