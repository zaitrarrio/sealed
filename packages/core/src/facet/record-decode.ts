/**
 * Record-then-decode diagnostic (Phase 3c port of sealed-tauri's record-then-decode).
 *
 * The filming phone records the camera frames it receives — raw bytes as delivered, with capture
 * timestamps — into a byte-capped ring buffer, then replays them offline through the SAME decode path
 * the live receiver uses (a fresh `BenchmarkMeter`, native decoder first with the existing JavaScript
 * fallback rules). A recorded session can therefore be re-decoded repeatedly — sealed vs LDA demod,
 * single vs dual — without re-filming, which is what diagnoses the open issues: the goodput-0 /
 * descriptor-starvation case (did the frames ever arrive?), the T2 harsh verification flakiness (a
 * wrong symbol slipping past per-frame checks, caught only by envelope AEAD at open), and the dual-code
 * same-frame decode rate.
 *
 * Adapted from tauri, not copied: tauri queues up to 600 raw RGBA frames (~2.2 GB worst case at
 * 1280×720) inside the Rust receiver. Sealed caps by BYTES — 300 MB on native (mobile), 120 MB on
 * web — evicting oldest-first, so the recording can never grow unbounded on a phone. The queue also
 * lives on the JavaScript side, in the core package, so it covers both the native-decoder path (raw
 * camera buffers) and the JavaScript path (RGBA images) with no FFI change, and the same code is
 * testable in Node.
 *
 * Privacy: recordings are local-only, in memory, never uploaded; there is no audio in a camera frame
 * and none is recorded. Nothing is recorded while the toggle is off. `clear()` deletes the recording.
 */
import { BenchmarkMeter, type BenchmarkReport } from "./bench";
import type { DemodKind, LdaMode } from "./demod-lda";
import type { GridFrameDecoder, NativePixelFormat } from "./native";
import type { FecLevel } from "./types";

/** Byte cap on native (mobile): 300 MB. At 1920×1080 RGB (~6.2 MB/frame) that is ~48 frames. */
export const RECORD_CAP_BYTES_NATIVE = 300 * 1024 * 1024;
/** Byte cap on web: 120 MB. */
export const RECORD_CAP_BYTES_WEB = 120 * 1024 * 1024;

/** Which cap applies on this platform. */
export function recordCapBytes(platform: "native" | "web"): number {
  return platform === "native" ? RECORD_CAP_BYTES_NATIVE : RECORD_CAP_BYTES_WEB;
}

/** One recorded camera frame: raw bytes exactly as received, with its capture timestamp. */
export interface RecordedFrame {
  /** Raw camera bytes (`rgb` from the camera) or RGBA pixels (JavaScript path). Copied on record. */
  data: Uint8Array;
  width: number;
  height: number;
  /** Bytes per row of `data`. */
  stride: number;
  format: NativePixelFormat;
  /** Capture timestamp, ms, in the caller's clock domain; only the gaps between frames matter. */
  at: number;
}

/** How much of the cap a recording is using, for the UI. */
export interface RecorderStats {
  frames: number;
  /** Bytes currently stored. Never exceeds `capBytes`. */
  bytesUsed: number;
  capBytes: number;
  /** Frames evicted oldest-first to stay under the cap. */
  evicted: number;
  /** Frames refused because a single frame is larger than the whole cap. */
  dropped: number;
}

/**
 * Byte-capped ring buffer of recorded camera frames. Oldest frames evict first when the cap is hit;
 * the cap is enforced by bytes, not frame count, and storage never grows past it.
 */
export class FrameRecorder {
  private readonly queue: RecordedFrame[] = [];
  private bytesUsed = 0;
  private evicted = 0;
  private dropped = 0;

  constructor(private readonly capBytes: number) {
    if (!Number.isFinite(capBytes) || capBytes <= 0) throw new RangeError("record cap must be a positive number of bytes");
  }

  /**
   * Stores one frame. The bytes are copied: camera buffers are recycled after delivery, so holding the
   * caller's array would corrupt the recording. Returns false when the frame was refused — a single
   * frame larger than the whole cap can never be stored — and true otherwise (evicting oldest frames
   * first as needed to stay under the cap).
   */
  record(frame: Omit<RecordedFrame, "data"> & { data: Uint8Array | Uint8ClampedArray }): boolean {
    // Copy into a plain Uint8Array: camera buffers are recycled after delivery, so holding the
    // caller's array would corrupt the recording, and an RGBA image may arrive clamped.
    const data = new Uint8Array(frame.data);
    if (data.length > this.capBytes) {
      this.dropped++;
      return false;
    }
    while (this.queue.length > 0 && this.bytesUsed + data.length > this.capBytes) {
      const old = this.queue.shift();
      if (!old) break;
      this.bytesUsed -= old.data.length;
      this.evicted++;
    }
    this.queue.push({ ...frame, data });
    this.bytesUsed += data.length;
    return true;
  }

  /** Frames in capture order. A snapshot: later records do not mutate a returned array. */
  frames(): RecordedFrame[] {
    return [...this.queue];
  }

  get frameCount(): number {
    return this.queue.length;
  }

  stats(): RecorderStats {
    return { frames: this.queue.length, bytesUsed: this.bytesUsed, capBytes: this.capBytes, evicted: this.evicted, dropped: this.dropped };
  }

  /** Deletes the recording. Local-only storage, so this is the whole delete path. */
  clear(): void {
    this.queue.length = 0;
    this.bytesUsed = 0;
    this.evicted = 0;
    this.dropped = 0;
  }
}

/** One-line storage summary for the UI, e.g. `12 frames · 74.3 MB / 300 MB cap`. */
export function formatRecordingStats(s: RecorderStats): string {
  const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  const tail = s.evicted > 0 || s.dropped > 0 ? ` · ${s.evicted} evicted${s.dropped > 0 ? ` · ${s.dropped} dropped` : ""}` : "";
  return `${s.frames} frames · ${mb(s.bytesUsed)} / ${mb(s.capBytes)} cap${tail}`;
}

export interface RecordDecodeOptions {
  /** Cell classifier for the replay; defaults to `sealed`. Re-decoding with `lda` is the A/B. */
  demod?: DemodKind;
  /**
   * Pins the inner FEC level. Omit it and the meter detects the level from the recording, the same way a
   * live film does. Pass it when the recording's protocol is already known.
   */
  fecLevel?: FecLevel;
  ldaMode?: LdaMode;
  /**
   * Fresh native decoder for the replay, or null for a JavaScript-only replay. Called once per
   * replay and disposed afterwards; the live run's decoder is NOT reused, so a replay cannot disturb
   * a run in progress and each replay starts from a clean decoder. Omit on the JavaScript path.
   */
  makeNative?: () => GridFrameDecoder | null;
  /** Called after each replayed frame (for a progress line on long recordings). */
  onProgress?: (replayed: number, total: number) => void;
}

export interface RecordDecodeResult {
  /** The same report the live Benchmark meter produces, from the replayed frames. */
  report: BenchmarkReport;
  /** Frames replayed (the recording's length at replay start). */
  replayed: number;
  /** Recording stats at replay start, so the report can say what it was decoded from. */
  recorded: RecorderStats;
  demod: DemodKind;
}

/**
 * Decodes a recording offline through the same path the live receiver uses: a fresh `BenchmarkMeter`
 * (native decoder first, JavaScript fallback per the meter's existing rules), fed the recorded frames
 * in capture order. The meter clock is driven by the recorded capture timestamps, so the replay's
 * elapsed time and goodput reproduce the live session's pacing; decode time per frame is real wall
 * time, as in the live run. The recording is snapshotted at the start, so a live run may keep
 * recording while a replay runs.
 */
export async function decodeRecording(recorder: FrameRecorder, opts: RecordDecodeOptions = {}): Promise<RecordDecodeResult> {
  const demod = opts.demod ?? "sealed";
  const frames = recorder.frames();
  const recorded = recorder.stats();
  // The meter clock is the recorded capture clock, rebased: only the gaps between frames matter, so
  // the replay's elapsed/goodput match the live session's pacing regardless of clock domain.
  let clockMs = 1000;
  const meter = new BenchmarkMeter({ now: () => clockMs, demod, ldaMode: opts.ldaMode, fecLevel: opts.fecLevel });
  const native = opts.makeNative?.() ?? null;
  try {
    if (native) {
      meter.useNative(native);
      meter.setDemod(demod, opts.ldaMode);
    }
    const first = frames[0];
    const firstAt = first ? first.at : 0;
    let replayed = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (!f) break;
      clockMs = 1000 + (f.at - firstAt);
      if (f.format === "rgba") {
        meter.pushImage({ data: f.data, width: f.width, height: f.height });
      } else {
        meter.pushRaw(f.data, f.width, f.height, f.stride, f.format);
      }
      replayed = i + 1;
      opts.onProgress?.(replayed, frames.length);
      if (meter.complete) break;
    }
    await meter.finished();
    return { report: meter.report(), replayed, recorded, demod };
  } finally {
    native?.dispose();
  }
}
