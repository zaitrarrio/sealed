/**
 * LearnedTransfer — End-to-End Streaming Pipeline for the Learned Optical Modem
 *
 * Implements full systematic RaptorQ fountain streaming over learned patch frames:
 * - Systematic RFC 6330 RaptorQ fountain encoding over 64-byte symbol packets.
 * - Self-describing optical stream: descriptor packets carry stream metadata (seed, size, sha256)
 *   and, for a Sealed envelope, the content key or Air-gap wrap.
 * - Spatial prime-step permutation across patch slots to bypass persistent localized glare.
 * - LearnedTransferReceiver: rotation-invariant anchor detection, homography projection,
 *   probabilistic neural equalization, 2D deconvolution, local pilot contrast estimation,
 *   calibrated soft LLR generation, glare erasure tracking, and RaptorQ block reconstruction.
 */
import { RaptorQEncoder, RaptorQDecoder, encodeOti, planOtiForLength, type Oti } from "../fec/index";
import { SymbolSchedule } from "./sender";
import { GridDetector, gridHomography, type LumaPlane } from "./detect";
import {
  TOTAL_PATCHES,
  type PatchPacket,
  type PatchType,
} from "./patch-modem";
import { renderLearnedPatchField } from "./learned-encoder";
import { chunkLearnedSeal, decodeLearnedSeal, encodeLearnedSeal, type LearnedSeal } from "./learned-seal";
import { LEARNED_PAYLOAD_BYTES } from "./learned-waveform";
import {
  ProbabilisticLearnedReceiver,
  type LearnedReceiverOptions,
  type LearnedDecodeResult,
} from "./learned-receiver";
import type { FacetFrame, ReceiveProgress, RgbaImage, StreamDescriptor, Tier } from "./types";
import { sha256 } from "../crypto/primitives";
import { ctEqual } from "../bytes";
import type { PatchStreamProgress } from "./patch-stream";

/** Prime step for spatial permutation of packets across display updates. */
const PERM_PRIME = 7;

/**
 * Sender: encodes arbitrary data with RaptorQ fountain coding into learned optical patch frames.
 * Fully compatible with FacetStream rendering.
 */
export class LearnedTransferSender {
  readonly tier: Tier = 5;
  readonly finished = false;
  readonly oti: Oti;
  readonly encoder: RaptorQEncoder;
  readonly symbolSize = LEARNED_PAYLOAD_BYTES;
  private sequence = 0;
  private readonly schedule: SymbolSchedule;
  readonly totalSymbols: number;
  readonly streamId: number;
  private readonly descriptorPayload: Uint8Array;
  private readonly dataLength: number;
  private readonly dataHash: Uint8Array;
  private readonly seed: number;
  private readonly sealChunks: readonly Uint8Array[];

  constructor(data: Uint8Array, seed = 0, streamId = 0x4c454152, seal?: LearnedSeal) {
    this.streamId = streamId;
    this.seed = seed >>> 0;
    this.dataLength = data.length;
    this.dataHash = sha256(data);
    this.oti = planOtiForLength(data.length, this.symbolSize);
    this.encoder = new RaptorQEncoder(data, this.oti);
    this.totalSymbols = Math.ceil(data.length / this.symbolSize);
    this.schedule = new SymbolSchedule(this.encoder, true, 1.0);

    // [0..3] seed, [4..7] length, [8..39] SHA-256 of the fountain payload.
    // [40] is 1 when a Sealed-envelope seal follows in later descriptor packets, [41] is the chunk count.
    this.descriptorPayload = new Uint8Array(LEARNED_PAYLOAD_BYTES);
    const view = new DataView(this.descriptorPayload.buffer, this.descriptorPayload.byteOffset, 8);
    view.setUint32(0, this.seed, false);
    view.setUint32(4, this.dataLength, false);
    this.descriptorPayload.set(this.dataHash, 8);
    this.sealChunks = seal ? chunkLearnedSeal(encodeLearnedSeal(seal)) : [];
    if (this.sealChunks.length > 0) {
      this.descriptorPayload[40] = 1;
      this.descriptorPayload[41] = this.sealChunks.length;
    }
  }

  /** Descriptor packet for this slot, or null when the slot should carry a fountain symbol. */
  private descriptorPacket(sequence: number, slot: number): { esi: number; payload: Uint8Array } | null {
    const n = this.sealChunks.length;
    if (n === 0) {
      if (sequence === 0 || slot === 0) return { esi: 0, payload: this.descriptorPayload };
      return null;
    }
    if (sequence === 0) {
      if (slot === 0) return { esi: 0, payload: this.descriptorPayload };
      if (slot <= n) return { esi: slot, payload: this.sealChunks[slot - 1] as Uint8Array };
      return null;
    }
    if (slot !== 0) return null;
    const k = sequence % (1 + n);
    if (k === 0) return { esi: 0, payload: this.descriptorPayload };
    return { esi: k, payload: this.sealChunks[k - 1] as Uint8Array };
  }

  next(): FacetFrame {
    const seq = this.sequence++;
    return {
      tier: 5,
      type: "data",
      holdRefreshes: 2, // 30 fps on 60 Hz display, 60 fps on 120 Hz display
      sequence: seq,
    };
  }

  qrModules(_frame?: FacetFrame): { size: number; modules: Uint8Array } | null {
    return null;
  }

  qrText(_frame?: FacetFrame): string | null {
    return null;
  }

  render(frame: FacetFrame, sizePx = 560): RgbaImage {
    const packets: PatchPacket[] = [];
    const epoch = frame.sequence % 4;
    for (let slot = 0; slot < TOTAL_PATCHES; slot++) {
      const patchId = (slot + epoch * PERM_PRIME) % TOTAL_PATCHES;

      const described = this.descriptorPacket(frame.sequence, slot);
      if (described) {
        packets.push({
          epoch,
          type: "descriptor",
          patchId,
          sbn: 0,
          esi: described.esi,
          payload: described.payload,
        });
      } else {
        const s = this.schedule.next() ?? { sbn: 0, esi: 0 };
        const payload = this.encoder.symbol(s.sbn, s.esi);
        packets.push({
          epoch,
          type: "data",
          patchId,
          sbn: s.sbn,
          esi: s.esi,
          payload,
        });
      }
    }

    return renderLearnedPatchField(packets, sizePx);
  }

  nextFrame(sizePx = 560): { frame: FacetFrame; image: RgbaImage } {
    const frame = this.next();
    const image = this.render(frame, sizePx);
    return { frame, image };
  }
}

/**
 * Receiver: captures frames through camera or optical channel, equalizes and decodes learned patches,
 * marks glare erasures, feeds valid symbols to RaptorQ, verifies SHA-256 hash, and reconstructs the data.
 */
export class LearnedTransferReceiver {
  private readonly detector = new GridDetector();
  private readonly receiver: ProbabilisticLearnedReceiver;
  private decoder: RaptorQDecoder | null = null;
  private streamId: number | null = null;
  private readonly receivedSymbols = new Set<string>();
  private readonly pendingData: { sbn: number; esi: number; payload: Uint8Array }[] = [];
  private packetsReceived = 0;
  private glareErasures = 0;
  private crcErrors = 0;
  private totalGmiAcc = 0;
  private gmiSamples = 0;
  private startedAt: number | null = null;
  private firstPacketAt: number | null = null;
  private resultBytes: Uint8Array | null = null;
  private expectedHash: Uint8Array | null = null;
  private payloadBytes: number | null = null;
  private verified: boolean | null = null;
  private oti: Oti | null = null;
  private anchorsSeen = 0;
  private lastAnchorAt: number | null = null;
  private sealChunkCount = 0;
  private readonly sealParts = new Map<number, Uint8Array>();
  private seal: LearnedSeal | null = null;

  constructor(expectedDataLength?: number, expectedHash?: Uint8Array, options?: LearnedReceiverOptions) {
    this.receiver = new ProbabilisticLearnedReceiver(options);
    if (expectedDataLength) {
      this.payloadBytes = expectedDataLength;
      this.oti = planOtiForLength(expectedDataLength, LEARNED_PAYLOAD_BYTES);
      this.decoder = new RaptorQDecoder(this.oti);
    }
    this.expectedHash = expectedHash ?? null;
  }

  get isLocked(): boolean {
    return this.packetsReceived > 0 || this.decoder !== null || this.anchorsSeen > 0;
  }

  get complete(): boolean {
    return this.decoder !== null && this.decoder.isComplete();
  }

  /** True once a Sealed-envelope seal has arrived, or when this stream has no seal (a benchmark payload). */
  get sealReady(): boolean {
    return this.sealChunkCount === 0 || this.seal !== null;
  }

  /** Stream descriptor for `openOpticalEnvelope`, once the seal and the length are both known. */
  get descriptor(): StreamDescriptor | null {
    if (!this.seal || !this.oti) return null;
    return {
      streamId: this.seal.streamId,
      tier: 5,
      oti: encodeOti(this.oti),
      ...(this.seal.cek ? { cek: this.seal.cek } : {}),
      ...(this.seal.wrap ? { wrap: this.seal.wrap } : {}),
      ...(this.seal.senderPublicKey ? { senderPublicKey: this.seal.senderPublicKey } : {}),
      ...(this.seal.senderLabel ? { senderLabel: this.seal.senderLabel } : {}),
      ...(this.seal.publisherFingerprint ? { publisherFingerprint: this.seal.publisherFingerprint } : {}),
      ...(this.seal.publisherSigningKey ? { publisherSigningKey: this.seal.publisherSigningKey } : {}),
      ...(this.seal.signature ? { signature: this.seal.signature } : {}),
      ...(this.seal.manifestDigest ? { manifestDigest: this.seal.manifestDigest } : {}),
    };
  }

  /** Progress in the shape the send/receive camera UI already renders. */
  facetProgress(framesSeen: number): ReceiveProgress {
    const needed = this.oti ? Math.ceil(this.oti.transferLength / LEARNED_PAYLOAD_BYTES) : 0;
    const got = this.receivedSymbols.size;
    return {
      streamId: this.seal?.streamId ?? null,
      tier: this.decoder || this.anchorsSeen > 0 ? 5 : null,
      framesSeen,
      framesDecoded: this.packetsReceived > 0 ? framesSeen : 0,
      symbolsReceived: got,
      symbolsNeeded: needed,
      blocksComplete: this.complete ? 1 : 0,
      blockCount: this.oti?.sourceBlocks ?? 0,
      fraction: needed > 0 ? Math.min(1, got / needed) : 0,
      symbolSize: this.decoder ? LEARNED_PAYLOAD_BYTES : null,
      recentLoss: null,
      calibrated: this.anchorsSeen > 0,
      complete: this.complete && this.verified === true && this.sealReady,
      glareErasures: this.glareErasures,
    };
  }

  get progress(): PatchStreamProgress & { meanGmi: number } {
    const now = performance.now();
    const elapsed = this.firstPacketAt ? (now - this.firstPacketAt) / 1000 : 0;
    const bytesDecoded = this.packetsReceived * LEARNED_PAYLOAD_BYTES;
    const goodput = elapsed > 0 ? bytesDecoded / elapsed : 0;
    const totalNeeded = this.oti ? Math.ceil(this.oti.transferLength / LEARNED_PAYLOAD_BYTES) : 0;

    return {
      streamId: this.streamId ?? 0x4c454152,
      isLocked: this.isLocked,
      anchorsSeen: this.anchorsSeen,
      packetsReceived: this.packetsReceived,
      packetsNeeded: totalNeeded,
      glareErasures: this.glareErasures,
      crcErrors: this.crcErrors,
      fraction: totalNeeded > 0 ? Math.min(1, this.packetsReceived / totalNeeded) : 0,
      complete: this.complete,
      goodputBytesPerSecond: Math.round(goodput),
      verified: this.verified,
      payloadBytes: this.payloadBytes,
      meanGmi: this.gmiSamples > 0 ? this.totalGmiAcc / this.gmiSamples : 1.0,
    };
  }

  /**
   * Processes one camera frame or simulated capture.
   * Returns true if at least one valid packet was decoded.
   */
  pushImage(image: RgbaImage, now = performance.now()): boolean {
    if (this.startedAt === null) this.startedAt = now;
    if (this.complete) return false;

    // 1. Detect rotation-invariant corner concentric anchors
    const sets = this.detector.detect(image);
    const luma = this.detector.luma;
    if (!luma || sets.length === 0) return false;

    this.anchorsSeen++;
    this.lastAnchorAt = now;

    let anyValidInFrame = false;

    for (const set of sets) {
      const h = gridHomography(set, 112, luma);
      if (!h) continue;

      const decoded = this.receiver.decodeFrame(luma, h);
      this.glareErasures += decoded.erasureCount;
      this.crcErrors += decoded.crcErrors;
      if (Number.isFinite(decoded.meanGmi)) {
        this.totalGmiAcc += decoded.meanGmi;
        this.gmiSamples++;
      }

      for (const pkt of decoded.validPackets) {
        if (this.firstPacketAt === null) this.firstPacketAt = now;

        if (pkt.type === "descriptor") {
          if (pkt.esi === 0) this.handleDescriptor(pkt.payload);
          else this.handleSealChunk(pkt.esi, pkt.payload);
          this.packetsReceived++;
          anyValidInFrame = true;
          continue;
        }

        const symKey = `${pkt.sbn}:${pkt.esi}`;
        if (this.receivedSymbols.has(symKey)) continue;
        this.receivedSymbols.add(symKey);
        this.packetsReceived++;
        anyValidInFrame = true;

        if (this.decoder) {
          this.decoder.add(pkt.sbn, pkt.esi, pkt.payload);
          this.checkCompletion();
        } else {
          this.pendingData.push({ sbn: pkt.sbn, esi: pkt.esi, payload: pkt.payload });
        }
      }

      if (anyValidInFrame) break;
    }

    return anyValidInFrame;
  }

  private handleDescriptor(payload: Uint8Array): void {
    if (payload.length > 41 && payload[40] === 1) this.sealChunkCount = payload[41] as number;
    this.tryAssembleSeal();
    if (this.decoder !== null) return;
    if (payload.length < 40) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const dataLength = view.getUint32(4, false);
    const hash = payload.slice(8, 40);

    if (dataLength === 0 || dataLength > 256 * 1024 * 1024) return;

    this.payloadBytes = dataLength;
    this.expectedHash = hash;
    this.oti = planOtiForLength(dataLength, LEARNED_PAYLOAD_BYTES);
    this.decoder = new RaptorQDecoder(this.oti);

    // Flush any pending data symbols
    for (const p of this.pendingData) {
      this.decoder.add(p.sbn, p.esi, p.payload);
    }
    this.pendingData.length = 0;
    this.checkCompletion();
  }

  private handleSealChunk(esi: number, payload: Uint8Array): void {
    if (esi < 1 || this.seal) return;
    this.sealParts.set(esi, payload.slice());
    this.tryAssembleSeal();
  }

  private tryAssembleSeal(): void {
    if (this.seal || this.sealChunkCount < 1) return;
    const parts: Uint8Array[] = [];
    for (let i = 1; i <= this.sealChunkCount; i++) {
      const part = this.sealParts.get(i);
      if (!part) return;
      parts.push(part);
    }
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      bytes.set(p, o);
      o += p.length;
    }
    try {
      this.seal = decodeLearnedSeal(bytes);
    } catch {
      this.sealParts.clear();
    }
  }

  private checkCompletion(): void {
    if (!this.decoder || !this.decoder.isComplete()) return;
    try {
      const data = this.decoder.result();
      if (!data) return;
      this.resultBytes = data;
      if (this.expectedHash) {
        const computed = sha256(data);
        this.verified = ctEqual(computed, this.expectedHash);
      } else {
        this.verified = true;
      }
    } catch {
      this.verified = false;
    }
  }

  result(): Uint8Array | null {
    return this.resultBytes;
  }
}
