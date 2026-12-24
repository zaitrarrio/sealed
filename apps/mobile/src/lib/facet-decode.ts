/**
 * Facet decode session (spec §7.6, ADR-0010) — the mobile counterpart of the web decode worker. Camera frames
 * arrive already converted to RGBA (frame-convert.ts); the session feeds FacetReceiver, opens the manifest part
 * as soon as it can (to show file names), and on completion unwraps (Air-gap, using the hardware device key)
 * or reads the in-clear key (Broadcast), then opens and verifies the Envelope.
 *
 * Frames are processed one at a time; the camera side drops frames while a decode is running, and RaptorQ
 * repair symbols cover what is missed.
 */
import {
  EnvelopeReader,
  FacetReceiver,
  LearnedTransferReceiver,
  airgapReceiverSas,
  openOpticalEnvelope,
  openOpticalEnvelopeToSink,
  unwrapKey,
  type CapabilityMeasurement,
  type DemodKind,
  type DeviceKeys,
  type FecLevel,
  type ExtractSink,
  type FileEntry,
  type LdaMode,
  type OpticalModem,
  type ReceiveProgress,
  type RgbaImage,
} from "@sealed/core";

export type DecodeMode = "airgap" | "broadcast";

export interface DecodeProgress {
  progress: ReceiveProgress;
  sas: string | null;
  senderLabel: string | null;
  files: { path: string; size: number }[] | null;
  /** From `FacetReceiver.measure()`: capture fps, pixels per cell, decode time, and Phase 0 receive metrics. */
  measurement: CapabilityMeasurement;
}

export interface OpenedFile {
  entry: FileEntry;
  data: Uint8Array;
}

export interface DecodeResult {
  mode: DecodeMode;
  files: OpenedFile[];
  sender: { label: string; signingPublicKey: Uint8Array; fingerprint?: Uint8Array } | null;
  publisher: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean } | null;
}

export interface DecodeSessionOptions {
  mode: DecodeMode;
  /** T5 films the learned modem. QR and the colour grid stay on the existing receiver. */
  modem?: OpticalModem;
  /** Air-gap: this device's keys and the nonce of the reverse key code it displayed. */
  airgap?: { device: DeviceKeys; nonce: Uint8Array };
  hybridRecipient?: import("@sealed/core/enterprise/crypto").Device;
  /**
   * Where completed files go. When set, the Envelope is opened straight into the sink chunk by chunk and
   * `DecodeResult.files` is empty — the plaintext never exists as a whole file in memory, which is what
   * keeps iOS from terminating the app at completion. Mobile receivers must set this; without it the
   * session falls back to the whole-file open (kept for tests and for callers that genuinely need bytes).
   */
  sink?: ExtractSink;
  /** Cell classifier for grid tiers (Phase 1b); the setting lives in device Settings and defaults to `sealed`. */
  demod?: DemodKind;
  ldaMode?: LdaMode;
  /** AprilTag tracking experiment (Phase 4, opt-in, default off). */
  apriltag?: boolean;
  /**
   * Negotiated FEC level for codec-v4 grid/palette streams (Mono/Quad/Octal, or T1–T3 at FEC-0/2).
   * Default FEC-1 (parity 48, the historical level). The native decoder is set separately by
   * OpticalCapture (setFec), mirroring demod/apriltag.
   */
  fecLevel?: FecLevel;
}

export class FacetDecodeSession {
  private receiver: FacetReceiver;
  private learned = new LearnedTransferReceiver();
  /** Set once a frame yields a valid T5 packet, so later frames stay on that modem. */
  private usingLearned = false;
  private framesSeen = 0;
  private manifestFiles: { path: string; size: number }[] | null = null;
  private manifestTried: object | null = null;
  private done = false;

  constructor(private readonly opts: DecodeSessionOptions) {
    this.receiver = new FacetReceiver({
      ...(opts.demod ? { demod: opts.demod } : {}),
      ...(opts.ldaMode ? { ldaMode: opts.ldaMode } : {}),
      ...(opts.apriltag !== undefined ? { apriltag: opts.apriltag } : {}),
      ...(opts.fecLevel !== undefined ? { fecLevel: opts.fecLevel } : {}),
    });
  }

  /** FEC level for codec-v4 streams; takes effect on the next frame (JavaScript receiver). */
  setFecLevel(level: FecLevel): void {
    this.receiver.setFecLevel(level);
  }

  get finished(): boolean {
    return this.done;
  }

  reset(): void {
    this.receiver = new FacetReceiver({
      ...(this.opts.demod ? { demod: this.opts.demod } : {}),
      ...(this.opts.ldaMode ? { ldaMode: this.opts.ldaMode } : {}),
      ...(this.opts.apriltag !== undefined ? { apriltag: this.opts.apriltag } : {}),
      ...(this.opts.fecLevel !== undefined ? { fecLevel: this.opts.fecLevel } : {}),
    });
    this.learned = new LearnedTransferReceiver();
    this.usingLearned = false;
    this.framesSeen = 0;
    this.manifestFiles = null;
    this.manifestTried = null;
    this.done = false;
  }

  /** True once this capture is reading the T5 learned modem. */
  get prefersLearned(): boolean {
    return this.opts.modem === "t5" || this.usingLearned;
  }

  /** Feeds one camera frame (pixel path). Returns the progress, and the result once the stream is complete. */
  async push(image: RgbaImage, timestampMs: number): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
    if (this.prefersLearned) {
      this.framesSeen++;
      this.learned.pushImage(image, timestampMs);
      return this.afterLearned();
    }
    return this.after(this.receiver.push(image, timestampMs));
  }

  /**
   * Tries the learned modem on a frame the grid decoder did not accept. Returns null when the frame
   * carried no valid T5 packet, leaving the grid receiver in charge.
   */
  async considerLearned(image: RgbaImage, timestampMs: number): Promise<{ update: DecodeProgress; result?: DecodeResult } | null> {
    if (this.done || this.prefersLearned) return null;
    if (!this.learned.pushImage(image, timestampMs)) return null;
    this.usingLearned = true;
    this.framesSeen++;
    return this.afterLearned();
  }

  /** Feeds frames decoded by the native grid decoder (ADR-0023) as header ∥ payload bytes. */
  async pushFrameBytes(frames: readonly Uint8Array[], timestampMs: number): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
    let p = this.receiver.progress;
    if (frames.length === 0) p = this.receiver.pushFrameBytes(new Uint8Array(0), timestampMs); // counts the frame for the fps estimate
    for (const f of frames) p = this.receiver.pushFrameBytes(f, timestampMs);
    return this.after(p);
  }

  /**
   * Feeds one QR code read by the platform detector (detector path) — the usual way on phones: no pixels are
   * decoded in JavaScript.
   */
  async pushCode(text: string, timestampMs: number): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
    return this.after(this.receiver.pushQrCode(text, timestampMs));
  }

  private async after(progress: ReceiveProgress): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
    await this.tryManifest();
    const update: DecodeProgress = {
      progress,
      sas: this.sas(),
      senderLabel: this.receiver.descriptor?.senderLabel ?? null,
      files: this.manifestFiles,
      measurement: this.receiver.measure(),
    };
    if (!progress.complete || this.done) return { update };
    this.done = true;
    return { update, result: this.opts.sink ? await this.openToSink(this.opts.sink) : await this.open() };
  }

  private sas(): string | null {
    const a = this.opts.airgap;
    if (!a) return null;
    const source = this.prefersLearned ? this.learned : this.receiver;
    return airgapReceiverSas(source, a.nonce, a.device.agreement.publicKey);
  }

  private async afterLearned(): Promise<{ update: DecodeProgress; result?: DecodeResult }> {
    if (this.learned.progress.verified === false) throw new Error("T5 stream failed its integrity check");
    const progress = this.learned.facetProgress(this.framesSeen);
    const update: DecodeProgress = {
      progress,
      sas: this.sas(),
      senderLabel: this.learned.descriptor?.senderLabel ?? null,
      files: this.manifestFiles,
      measurement: {
        captureFps: 0,
        pixelsPerCell: 0,
        decodeMsPerFrame: 0,
        metrics: { trackSource: null, cornerErrorPx: null, crcFailedTiles: null, glareSuspectTiles: null, stageTimes: null, zeroTileStreak: 0 },
      },
    };
    if (!progress.complete || this.done) return { update };
    this.done = true;
    return { update, result: this.opts.sink ? await this.openLearnedToSink(this.opts.sink) : await this.openLearned() };
  }

  private async openLearned(): Promise<DecodeResult> {
    const opened = await openOpticalEnvelope(this.learned, { ...(this.opts.airgap ? { device: this.opts.airgap.device } : {}), ...(this.opts.hybridRecipient ? { hybridRecipient: this.opts.hybridRecipient } : {}) });
    const s = opened.manifest.sender;
    return {
      mode: opened.mode,
      files: opened.files.map((f) => ({ entry: f.entry, data: f.data })),
      sender: s ? { label: s.label, signingPublicKey: s.signingPublicKey, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : null,
      publisher: opened.publisher ?? null,
    };
  }

  private async openLearnedToSink(sink: ExtractSink): Promise<DecodeResult> {
    const opened = await openOpticalEnvelopeToSink(this.learned, { ...(this.opts.airgap ? { device: this.opts.airgap.device } : {}), ...(this.opts.hybridRecipient ? { hybridRecipient: this.opts.hybridRecipient } : {}) }, sink);
    const s = opened.manifest.sender;
    return {
      mode: opened.mode,
      files: [],
      sender: s ? { label: s.label, signingPublicKey: s.signingPublicKey, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : null,
      publisher: opened.publisher ?? null,
    };
  }

  private async tryManifest(): Promise<void> {
    if (this.manifestFiles) return;
    const d = this.receiver.descriptor;
    if (!d?.manifestPart || this.manifestTried === d) return;
    this.manifestTried = d;
    try {
      let cek: Uint8Array | null = null;
      if (d.cek) cek = d.cek;
      else if (d.wrap && this.opts.airgap && d.wrap.length <= 1024) cek = await unwrapKey(d.wrap, this.opts.airgap.device.agreement, { kind: "airgap", streamId: d.streamId });
      if (!cek) return;
      const reader = await EnvelopeReader.open(d.manifestPart, cek);
      this.manifestFiles = reader.manifest.files.map((f: FileEntry) => ({ path: f.path, size: f.size }));
    } catch {
      // Not decodable yet (or not for this device); the final open reports real errors.
    }
  }

  private async open(): Promise<DecodeResult> {
    const opened = await openOpticalEnvelope(this.receiver, { ...(this.opts.airgap ? { device: this.opts.airgap.device } : {}), ...(this.opts.hybridRecipient ? { hybridRecipient: this.opts.hybridRecipient } : {}) });
    const s = opened.manifest.sender;
    return {
      mode: opened.mode,
      files: opened.files.map((f) => ({ entry: f.entry, data: f.data })),
      sender: s ? { label: s.label, signingPublicKey: s.signingPublicKey, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : null,
      publisher: opened.publisher ?? null,
    };
  }

  /**
   * Streaming open into a caller-owned sink. The result carries no file bytes (`files` is empty) — the
   * caller reads what was stored from the sink itself. This is the path every mobile receive must use.
   */
  private async openToSink(sink: ExtractSink): Promise<DecodeResult> {
    const opened = await openOpticalEnvelopeToSink(this.receiver, { ...(this.opts.airgap ? { device: this.opts.airgap.device } : {}), ...(this.opts.hybridRecipient ? { hybridRecipient: this.opts.hybridRecipient } : {}) }, sink);
    const s = opened.manifest.sender;
    return {
      mode: opened.mode,
      files: [],
      sender: s ? { label: s.label, signingPublicKey: s.signingPublicKey, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : null,
      publisher: opened.publisher ?? null,
    };
  }
}
