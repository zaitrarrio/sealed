/**
 * Optical transfer flows over Facet: Air-gap secure (spec §6.5) and Broadcast open (spec §6.6).
 *
 * Air-gap: the receiver shows a reverse key code (receiver DAK public key, nonce rn, capability tier, label). The
 * sender scans it, seals the Envelope, wraps the CEK to the receiver's key with HPKE (Base mode with an ephemeral
 * sender key, or Auth mode with the sender's device agreement key), and streams descriptor + data frames. Both
 * sides display the Air-gap SAS = HKDF(rn, stream_id, "sealed/v1/airgap" ∥ receiver_pub ∥ sender_pub).
 *
 * Broadcast: the CEK travels in clear in the descriptor. A publisher identity signs (type "broadcast")
 * {1: stream_id, 2: OTI, 3: manifest digest}; the Envelope manifest is additionally signed by the same key through
 * sealEnvelope's sender option, and the receiver checks that both signatures come from the same key.
 */
import { concat, ctEqual } from "../bytes";
import { randomBytes, sha256 } from "../crypto/primitives";
import { SoftwareAgreementKey, type AgreementKey, type DeviceKeys, type SigningKey } from "../crypto/keys";
import { signObject, verifyObject } from "../crypto/sig";
import { airgapSas } from "../crypto/sas";
import { compress } from "../crypto/keyid";
import { unwrapKey, wrapKey } from "../crypto/wrap";
import { reverseKeyCode, type ParsedCode } from "../protocol/codes";
import { HEADER_LENGTH, decodeHeader, openEnvelopeToSink, sealEnvelope, type EnvelopeInput, type ExtractSink, type OpenedFile } from "../envelope/envelope";
import type { Manifest } from "../envelope/manifest";
import { encodeOti } from "../fec/index";
import type { FecLevel, StreamDescriptor, Tier } from "./types";
import { FacetSender } from "./sender";
import { LearnedTransferSender } from "./learned-transfer";
import type { LearnedSeal } from "./learned-seal";
import { DEFAULT_FEC_LEVEL, isFecLevel, isPaletteTier, isTier, paletteMaskBit, planStreamOti, symbolSizeFor } from "./tiers";
import type { Device, PublicDevice } from "../enterprise/crypto";
import { hybridWrapMarker, isHybridWrapMarker, packHybridOpticalPayload, unpackHybridOpticalPayload } from "../signal/private-flow";
import { openHybridCek, wrapHybridCek } from "../signal/hybrid-wrap";

const AIRGAP_TTL_SECONDS = 24 * 3600;
// T0 (QR) by default: every phone and most browsers can read it with the platform's own detector, which keeps
// up with the stream; the colour-grid tiers use the native grid decoder when the build ships it (ADR-0023),
// falling back to the JavaScript pixel decoder.
const DEFAULT_AIRGAP_TIER: Tier = 0;
const DEFAULT_BROADCAST_TIER: Tier = 0;

/** How a screen transfer is drawn. QR is the default; T5 is the learned 4-level modem. */
export type OpticalModem = "qr" | "t5";

export function opticalModemSetting(v: unknown): OpticalModem {
  return v === "t5" ? "t5" : "qr";
}

/** What `openOpticalEnvelope` needs: the reconstructed envelope and its descriptor. */
export interface OpticalSource {
  result(): Uint8Array | null;
  readonly descriptor: StreamDescriptor | null;
}

function learnedSender(envelope: Uint8Array, streamId: Uint8Array, seal: LearnedSeal): LearnedTransferSender {
  const id = new DataView(streamId.buffer, streamId.byteOffset, streamId.byteLength).getUint32(0, false);
  return new LearnedTransferSender(envelope, id, id, seal);
}

/** Error raised when an optical Envelope cannot be opened (missing key material, wrong device, bad signature). */
export class OpticalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpticalError";
  }
}

/** Receiver step 1 (§6.5): a reverse key code to display, and the nonce to keep for the SAS. */
export function createReverseKeyOffer(
  origin: string,
  device: { agreement: AgreementKey },
  label: string,
  tier: Tier,
  opts?: { apriltag?: boolean; fecLevel?: FecLevel; paletteMask?: number },
): { code: string; nonce: Uint8Array } {
  if (!isTier(tier)) throw new RangeError(`invalid capability tier ${String(tier)}`);
  const nonce = randomBytes(16);
  const code = reverseKeyCode(origin, {
    receiverPublicKey: device.agreement.publicKey,
    nonce,
    tier,
    label,
    ...(opts?.apriltag ? { apriltag: true } : {}),
    ...(opts?.fecLevel !== undefined ? { fecLevel: opts.fecLevel } : {}),
    ...(opts?.paletteMask ? { paletteMask: opts.paletteMask } : {}),
  });
  return { code, nonce };
}

export interface OpticalNegotiation {
  tier: Tier;
  fecLevel: FecLevel;
  /** True when the receiver did not advertise what was requested and the stream fell back cleanly. */
  fallback: boolean;
  reason: string | null;
}

/**
 * Sender/receiver agreement for palette tiers + FEC levels. The receiver's advertised FEC level is
 * authoritative for codec-v4 streams (its decoder is configured to it); a palette tier is used only
 * when the receiver advertised that palette bit. Without the advertisement the stream falls back to
 * the receiver's grid tier at FEC-1 / codec v2 — exactly what an older receiver can decode.
 */
export function negotiateOptical(
  requestedTier: Tier,
  requestedFec: FecLevel,
  rk: { tier: number; fecLevel: number | null; paletteMask: number },
): OpticalNegotiation {
  const advertisedFec = isFecLevel(rk.fecLevel) ? rk.fecLevel : null;
  if (isPaletteTier(requestedTier)) {
    if (advertisedFec !== null && (rk.paletteMask & paletteMaskBit(requestedTier)) !== 0) {
      return { tier: requestedTier, fecLevel: advertisedFec, fallback: advertisedFec !== requestedFec, reason: advertisedFec !== requestedFec ? `receiver advertised FEC-${advertisedFec}` : null };
    }
    const tier = (rk.tier >= 1 && rk.tier <= 3 ? rk.tier : 0) as Tier;
    return { tier, fecLevel: DEFAULT_FEC_LEVEL, fallback: true, reason: "receiver did not advertise palette/FEC (codec v4); fell back to its grid tier at FEC-1" };
  }
  if (requestedTier >= 1 && requestedTier <= 3 && requestedFec !== DEFAULT_FEC_LEVEL) {
    if (advertisedFec !== null) {
      return { tier: requestedTier, fecLevel: advertisedFec, fallback: advertisedFec !== requestedFec, reason: advertisedFec !== requestedFec ? `receiver advertised FEC-${advertisedFec}` : null };
    }
    return { tier: requestedTier, fecLevel: DEFAULT_FEC_LEVEL, fallback: true, reason: "receiver did not advertise FEC levels (codec v4); fell back to FEC-1" };
  }
  return { tier: requestedTier, fecLevel: DEFAULT_FEC_LEVEL, fallback: false, reason: null };
}

/** The Envelope's manifest part (header ∥ sealed manifest). */
export function manifestPartOf(envelope: Uint8Array): Uint8Array {
  const h = decodeHeader(envelope);
  const end = HEADER_LENGTH + h.manifestLength;
  if (envelope.length < end) throw new OpticalError("truncated envelope");
  return envelope.subarray(0, end);
}

/** Shape of a T0 stream: bytes per QR code (a QR_PROFILES size) and display refreshes per frame at 60 Hz. */
export interface QrStreamOptions {
  symbolSize?: number;
  holdRefreshes60?: number;
}

/** Sender steps 2–3 (§6.5). */
export function prepareAirgapStream(o: {
  files: readonly EnvelopeInput[];
  reverseKey: Extract<ParsedCode, { kind: "reverse-key" }>;
  senderKeys?: DeviceKeys;
  senderLabel: string;
  tier: 5;
  qr?: QrStreamOptions;
  apriltag?: boolean;
  fecLevel?: FecLevel;
}): Promise<{ sender: LearnedTransferSender; sas: string; transferId: Uint8Array; negotiation: OpticalNegotiation }>;
export function prepareAirgapStream(o: {
  files: readonly EnvelopeInput[];
  reverseKey: Extract<ParsedCode, { kind: "reverse-key" }>;
  senderKeys?: DeviceKeys;
  senderLabel: string;
  tier?: Tier;
  qr?: QrStreamOptions;
  apriltag?: boolean;
  fecLevel?: FecLevel;
  hybrid?: { sender: Device; recipient: PublicDevice };
}): Promise<{ sender: FacetSender; sas: string; transferId: Uint8Array; negotiation: OpticalNegotiation }>;
export async function prepareAirgapStream(o: {
  files: readonly EnvelopeInput[];
  reverseKey: Extract<ParsedCode, { kind: "reverse-key" }>;
  senderKeys?: DeviceKeys;
  senderLabel: string;
  tier?: Tier;
  /** T0 stream shape: bytes per QR code and frame hold (ADR-0019). */
  qr?: QrStreamOptions;
  /**
   * Phase 4: the sender's own AprilTag experiment flag. v3 is emitted only when this is true AND the
   * receiver advertised v3 in its reverse key (`rk.apriltag`); otherwise the stream stays at v2.
   */
  apriltag?: boolean;
  /** Sender's FEC preference; the receiver's advertised level wins for v4 streams (see negotiateOptical). */
  fecLevel?: FecLevel;
  hybrid?: { sender: Device; recipient: PublicDevice };
}): Promise<{ sender: FacetSender | LearnedTransferSender; sas: string; transferId: Uint8Array; negotiation: OpticalNegotiation }> {
  const rk = o.reverseKey;
  const requested = o.tier ?? (isTier(rk.tier) ? rk.tier : DEFAULT_AIRGAP_TIER);
  const negotiation = negotiateOptical(requested, isFecLevel(o.fecLevel) ? o.fecLevel : DEFAULT_FEC_LEVEL, rk);
  // T5 is a different modem, not a higher colour-grid tier. Use it only when the receiver offered it.
  // Palette tiers are negotiated by mask (not by numeric tier order); other tiers cap at the receiver's.
  const tier = (requested === 5 ? 5 : isPaletteTier(requested) || negotiation.fallback ? negotiation.tier : isTier(rk.tier) ? Math.min(requested, rk.tier) : requested) as Tier;
  if (tier === 5 && rk.tier !== 5) throw new OpticalError("this receiver did not offer the T5 learned modem");
  const streamId = randomBytes(4);
  const transferId = randomBytes(16);
  const cek = randomBytes(32);
  const ephemeral = o.senderKeys ? null : new SoftwareAgreementKey();
  const senderAgreement: AgreementKey = o.senderKeys ? o.senderKeys.agreement : (ephemeral as SoftwareAgreementKey);
  const classicalWrap = await wrapKey(cek, rk.receiverPublicKey, { kind: "airgap", streamId }, o.senderKeys ? o.senderKeys.agreement : undefined);
  const { bytes: sealed } = await sealEnvelope(o.files, {
    transferId,
    cek,
    ttlSeconds: AIRGAP_TTL_SECONDS,
    pad: false,
    ...(o.senderKeys ? { sender: { key: o.senderKeys.signing, label: o.senderLabel } } : {}),
  });
  let bytes = sealed;
  let wrap = classicalWrap;
  if (o.hybrid) {
    wrap = hybridWrapMarker();
    const hybrid = wrapHybridCek(o.hybrid.sender, o.hybrid.recipient, cek, {
      mode: "airgap",
      transferId,
      expires: Date.now() + AIRGAP_TTL_SECONDS * 1000,
    });
    bytes = packHybridOpticalPayload(sealed, { wrap: hybrid, sender: o.hybrid.sender.public });
  }
  const manifestPart = manifestPartOf(o.hybrid ? sealed : bytes).slice();
  if (tier === 5) {
    const sender = learnedSender(bytes, streamId, {
      mode: "airgap",
      streamId,
      senderPublicKey: senderAgreement.publicKey,
      wrap,
      senderLabel: o.senderLabel,
    });
    const sas = airgapSas(rk.nonce, streamId, rk.receiverPublicKey, senderAgreement.publicKey);
    return { sender, sas, transferId, negotiation };
  }
  const sender = new FacetSender({
    envelope: bytes,
    tier,
    streamId,
    descriptor: { senderPublicKey: senderAgreement.publicKey, wrap, manifestPart, senderLabel: o.senderLabel },
    ...(o.qr ? { qr: o.qr } : {}),
    // v3 only when both sides opted in (receiver advertisement + sender experiment); T0 ignores it.
    ...(o.apriltag === true && rk.apriltag === true ? { codecVersion: 3 as const } : {}),
    fecLevel: negotiation.fecLevel,
  });
  const sas = airgapSas(rk.nonce, streamId, rk.receiverPublicKey, senderAgreement.publicKey);
  return { sender, sas, transferId, negotiation };
}

/** Receiver step 2 (§6.5): the SAS to compare, once a descriptor carrying the sender key has been decoded. */
export function airgapReceiverSas(receiver: OpticalSource, nonce: Uint8Array, receiverPublicKey: Uint8Array): string | null {
  const d = receiver.descriptor;
  if (!d || !d.senderPublicKey) return null;
  return airgapSas(nonce, d.streamId, receiverPublicKey, d.senderPublicKey);
}

export interface BroadcastPublisher {
  signing: SigningKey;
  fingerprint: Uint8Array;
  label: string;
}

/** Signed object of a Broadcast descriptor (§6.6): {1: stream_id, 2: OTI, 3: manifest digest}. */
function broadcastObject(streamId: Uint8Array, oti: Uint8Array, manifestDigest: Uint8Array): { 1: Uint8Array; 2: Uint8Array; 3: Uint8Array } {
  return { 1: streamId, 2: oti, 3: manifestDigest };
}

/** Sender side of Broadcast (§6.6). The client MUST warn the user before starting it (anyone in view can receive). */
export function prepareBroadcastStream(o: {
  files: readonly EnvelopeInput[];
  publisher?: BroadcastPublisher;
  tier: 5;
  interleaveCompatible?: boolean;
  qr?: QrStreamOptions;
  apriltag?: boolean;
  fecLevel?: FecLevel;
}): Promise<{ sender: LearnedTransferSender; transferId: Uint8Array }>;
export function prepareBroadcastStream(o: {
  files: readonly EnvelopeInput[];
  publisher?: BroadcastPublisher;
  tier?: Tier;
  interleaveCompatible?: boolean;
  qr?: QrStreamOptions;
  apriltag?: boolean;
  fecLevel?: FecLevel;
}): Promise<{ sender: FacetSender; transferId: Uint8Array }>;
export async function prepareBroadcastStream(o: {
  files: readonly EnvelopeInput[];
  publisher?: BroadcastPublisher;
  tier?: Tier;
  interleaveCompatible?: boolean;
  /** T0 stream shape: bytes per QR code and frame hold (ADR-0019). */
  qr?: QrStreamOptions;
  /** Phase 4: emit v3 (AprilTag corners) instead of v2. The sender's own experiment flag; receivers without it reject v3 cleanly. */
  apriltag?: boolean;
  /** FEC level for the broadcast grid/palette stream (no reverse key: receivers must be set to match). */
  fecLevel?: FecLevel;
}): Promise<{ sender: FacetSender | LearnedTransferSender; transferId: Uint8Array }> {
  const tier = o.tier ?? DEFAULT_BROADCAST_TIER;
  if (!isTier(tier)) throw new RangeError(`invalid tier ${String(tier)}`);
  const streamId = randomBytes(4);
  const transferId = randomBytes(16);
  const cek = randomBytes(32);
  const { bytes } = await sealEnvelope(o.files, {
    transferId,
    cek,
    ttlSeconds: AIRGAP_TTL_SECONDS,
    pad: false,
    ...(o.publisher ? { sender: { key: o.publisher.signing, label: o.publisher.label, fingerprint: o.publisher.fingerprint } } : {}),
  });
  const manifestPart = manifestPartOf(bytes).slice();
  const manifestDigest = sha256(manifestPart);
  const descriptor: ConstructorParameters<typeof FacetSender>[0]["descriptor"] = { cek, manifestDigest, manifestPart };
  let compatibleSignature: Uint8Array | undefined;
  if (o.publisher) {
    descriptor.publisherFingerprint = o.publisher.fingerprint;
    descriptor.publisherSigningKey = o.publisher.signing.publicKey;
    // The signature binds the OTI, which includes the symbol size, so it is computed with the same QR size.
    const t0Size = o.qr?.symbolSize;
    descriptor.signature = await signObject(o.publisher.signing, "broadcast", broadcastObject(streamId, encodeOti(planStreamOti(bytes.length, tier, tier === 0 ? t0Size : symbolSizeFor(tier, isFecLevel(o.fecLevel) ? o.fecLevel : DEFAULT_FEC_LEVEL))), manifestDigest));
    if (o.interleaveCompatible && tier !== 0) {
      compatibleSignature = await signObject(o.publisher.signing, "broadcast", broadcastObject(streamId, encodeOti(planStreamOti(bytes.length, 0, t0Size)), manifestDigest));
    }
  }
  if (tier === 5) {
    const seal: LearnedSeal = { mode: "broadcast", streamId, cek };
    if (o.publisher && descriptor.signature && descriptor.publisherSigningKey && descriptor.publisherFingerprint && descriptor.manifestDigest) {
      seal.publisherFingerprint = descriptor.publisherFingerprint;
      seal.publisherSigningKey = descriptor.publisherSigningKey;
      seal.signature = descriptor.signature;
      seal.manifestDigest = descriptor.manifestDigest;
    }
    return { sender: learnedSender(bytes, streamId, seal), transferId };
  }
  const sender = new FacetSender({
    envelope: bytes,
    tier,
    streamId,
    descriptor,
    loop: true,
    interleaveCompatible: o.interleaveCompatible === true,
    ...(compatibleSignature ? { compatibleSignature } : {}),
    ...(o.qr ? { qr: o.qr } : {}),
    ...(o.apriltag === true ? { codecVersion: 3 as const } : {}),
    ...(isFecLevel(o.fecLevel) ? { fecLevel: o.fecLevel } : {}),
  });
  return { sender, transferId };
}

export interface OpenedOptical {
  manifest: Manifest;
  files: OpenedFile[];
  mode: "airgap" | "broadcast";
  publisher?: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean };
}

export interface OpenedOpticalStream {
  manifest: Manifest;
  mode: "airgap" | "broadcast";
  publisher?: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean };
}

/**
 * Opens the Envelope a receiver reconstructed, streaming the plaintext straight into `sink` instead of
 * materializing whole files (see `openEnvelopeToSink`). The returned object carries no file bytes — only the
 * manifest, mode and publisher verdict. Mobile receivers must use this: the whole-file open peaks at ~2.5–3×
 * the file size in RAM at completion, which iOS answers by terminating the app.
 */
export async function openOpticalEnvelopeToSink(receiver: OpticalSource, o: { device?: DeviceKeys; expectedSenderAgreementKey?: Uint8Array; hybridRecipient?: Device }, sink: ExtractSink): Promise<OpenedOpticalStream> {
  let envelope = receiver.result();
  const d = receiver.descriptor;
  if (!envelope || !d) throw new OpticalError("the optical stream is not complete");
  if (d.cek) return openBroadcastToSink(envelope, d, sink);
  if (!d.wrap) throw new OpticalError("descriptor carries neither a wrap nor a content key");
  if (isHybridWrapMarker(d.wrap)) {
    if (!o.hybridRecipient) throw new OpticalError("incompatible-recipient");
    let unpacked;
    try {
      unpacked = unpackHybridOpticalPayload(envelope);
    } catch (e) {
      throw new OpticalError(`cannot read the hybrid wrap: ${(e as Error).message}`);
    }
    let cek: Uint8Array;
    try {
      cek = openHybridCek(o.hybridRecipient, unpacked.meta.sender, unpacked.meta.wrap, {
        mode: "airgap",
        transferId: unpacked.meta.wrap.transferId,
        expires: unpacked.meta.wrap.expires,
      });
    } catch (e) {
      throw new OpticalError(`cannot unwrap the hybrid content key: ${(e as Error).message}`);
    }
    const { manifest } = await openEnvelopeToSink(unpacked.envelope, cek, sink);
    cek.fill(0);
    return { manifest, mode: "airgap" };
  }
  if (!o.device) throw new OpticalError("an Air-gap transfer needs this device's keys to open");
  let cek: Uint8Array;
  try {
    cek = await unwrapKey(d.wrap, o.device.agreement, { kind: "airgap", streamId: d.streamId }, o.expectedSenderAgreementKey);
  } catch (e) {
    throw new OpticalError(`cannot unwrap the content key: ${(e as Error).message}`);
  }
  // HPKE Auth already authenticated the pinned sender; also require the key shown in the SAS to be that sender.
  if (o.expectedSenderAgreementKey && d.senderPublicKey && !ctEqual(compress(d.senderPublicKey), compress(o.expectedSenderAgreementKey))) {
    throw new OpticalError("descriptor sender key does not match the pinned sender");
  }
  const { manifest } = await openEnvelopeToSink(envelope, cek, sink);
  return { manifest, mode: "airgap" };
}

async function openBroadcastToSink(envelope: Uint8Array, d: StreamDescriptor, sink: ExtractSink): Promise<OpenedOpticalStream> {
  const cek = d.cek as Uint8Array;
  const { manifest } = await openEnvelopeToSink(envelope, cek, sink);
  if (!d.signature && !d.publisherSigningKey) return { manifest, mode: "broadcast" };
  const signingKey = d.publisherSigningKey ?? new Uint8Array(0);
  const fingerprint = d.publisherFingerprint ?? new Uint8Array(0);
  let valid = false;
  if (d.signature && d.publisherSigningKey && d.manifestDigest) {
    const digestOk = ctEqual(sha256(manifestPartOf(envelope)), d.manifestDigest);
    const sigOk = verifyObject(d.publisherSigningKey, "broadcast", broadcastObject(d.streamId, d.oti, d.manifestDigest), d.signature);
    // openEnvelope verified the manifest signature itself; require it to be by the same key.
    const manifestOk = manifest.sender !== undefined && manifest.signature !== undefined && ctEqual(manifest.sender.signingPublicKey, d.publisherSigningKey);
    valid = digestOk && sigOk && manifestOk;
  }
  return { manifest, mode: "broadcast", publisher: { fingerprint, signingKey, signatureValid: valid } };
}

/**
 * Opens the Envelope a receiver reconstructed. Air-gap needs `device` (the receiver's DAK unwraps the CEK);
 * `expectedSenderAgreementKey` requires HPKE Auth mode from a pinned sender. Broadcast needs nothing; the
 * publisher signature result is reported, not enforced (the UI shows "Signature present, publisher not
 * verified" unless the fingerprint is pinned).
 *
 * This materializes every file in memory. Prefer `openOpticalEnvelopeToSink` when the caller only stores the
 * files (the phone must — see above).
 */
export async function openOpticalEnvelope(receiver: OpticalSource, o: { device?: DeviceKeys; expectedSenderAgreementKey?: Uint8Array; hybridRecipient?: Device }): Promise<OpenedOptical> {
  const files: OpenedFile[] = [];
  let current: Uint8Array[] = [];
  const opened = await openOpticalEnvelopeToSink(receiver, o, {
    onFileStart: () => {
      current = [];
    },
    onFileData: (_e, chunk) => {
      current.push(chunk.slice());
    },
    onFileEnd: (entry) => {
      files.push({ entry, data: concat(...current) });
    },
  });
  return { ...opened, files };
}
