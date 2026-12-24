/** Messages between the capture page and the Facet decode worker. */
import type { DemodKind, FecLevel, ReceiveProgress, Tier } from "@sealed/core";

export type DecodeMode = "airgap" | "broadcast";

export interface WorkerInit {
  type: "init";
  mode: DecodeMode;
  /** Local decoder bytes already checked before the receiver displayed its QR code. */
  nativeWasm?: ArrayBuffer | null;
  /** T5 films the learned modem from camera pixels. Absent means QR and the colour grid. */
  modem?: "qr" | "t5";
  /**
   * Tiers to decode from camera frames (default all). [0] skips the colour-grid search, which costs hundreds of
   * milliseconds per frame, when only QR frames are expected.
   */
  tiers?: Tier[];
  /**
   * Cell classifier for grid tiers (tauri port Phase 1b): `sealed` is the built-in decoder, `lda` the ported
   * tauri LDA colour demodulator. Default `sealed`. Applied to the JavaScript receiver AND the native WASM
   * decoder, so the choice is never a no-op on the path that does the real work.
   */
  demod?: DemodKind;
  /**
   * AprilTag tracking experiment (tauri port Phase 4, opt-in, default off): when true, the receiver locks
   * v3 frames (tag36h11 corners) with the ported AprilTag tracker, on the JavaScript receiver AND the native
   * WASM decoder. v3 frames are still rejected cleanly when this is false.
   */
  apriltag?: boolean;
  /**
   * Negotiated FEC level for codec-v4 grid/palette streams (Mono/Quad/Octal, or T1–T3 at FEC-0/2).
   * Default FEC-1 (parity 48, the historical level). Applied to the JavaScript receiver AND the
   * native WASM decoder; a stream sent at another level will not decode.
   */
  fecLevel?: FecLevel;
  /** Hybrid recipient for new private Air-gap writes. */
  hybridRecipient?: import("@sealed/core/enterprise/crypto").Device;
  /** Air-gap: this device's keys (non-extractable CryptoKeys clone into the worker) and the reverse-key nonce. */
  airgap?: {
    agreementPrivate: CryptoKey;
    agreementPublic: Uint8Array;
    signingPrivate: CryptoKey;
    signingPublic: Uint8Array;
    nonce: Uint8Array;
  };
}

/** A captured frame: a VideoFrame (MediaStreamTrackProcessor) or an ImageBitmap (rVFC fallback). */
export interface WorkerFrame {
  type: "frame";
  frame: VideoFrame | ImageBitmap;
  timestamp: number;
}

/** A QR code read on the main thread by the browser's BarcodeDetector (its text). */
export interface WorkerCode {
  type: "code";
  text: string;
  timestamp: number;
}

export type ToWorker = WorkerInit | WorkerFrame | WorkerCode | { type: "reset" };

export interface OpenedFileMessage {
  path: string;
  size: number;
  mediaType: string;
  mtime?: number;
  data: Uint8Array;
}

export type FromWorker =
  | { type: "note"; message: string }
  | { type: "progress"; progress: ReceiveProgress; sas: string | null; senderLabel: string | null; files: { path: string; size: number }[] | null; queue: number; measurement: { captureFps: number; pixelsPerCell: number; decodeMsPerFrame: number }; nativeDecoder: boolean }
  | {
      type: "complete";
      mode: DecodeMode;
      files: OpenedFileMessage[];
      sender: { label: string; signingPublicKey: Uint8Array; fingerprint?: Uint8Array } | null;
      publisher: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean } | null;
    }
  | { type: "error"; message: string };
