/**
 * Acoustic Air-gap and Broadcast flows. Same trust paths as optical (spec §6.5–6.6): reverse-key + SAS for
 * strangers, pinned Auth wraps for contacts, open CEK for Broadcast. The transport is speaker → microphone.
 */
import { concat, ctEqual } from "../bytes";
import { randomBytes, sha256 } from "../crypto/primitives";
import { SoftwareAgreementKey, type AgreementKey, type DeviceKeys } from "../crypto/keys";
import { signObject, verifyObject } from "../crypto/sig";
import { airgapSas } from "../crypto/sas";
import { compress } from "../crypto/keyid";
import { unwrapKey, wrapKey } from "../crypto/wrap";
import type { ParsedCode } from "../protocol/codes";
import { openEnvelopeToSink, sealEnvelope, type EnvelopeInput, type ExtractSink, type OpenedFile } from "../envelope/envelope";
import type { Manifest } from "../envelope/manifest";
import { encodeOti, planOtiForLength } from "../fec/index";
import { manifestPartOf, type BroadcastPublisher } from "../facet/optical";
import type { Device, PublicDevice } from "../enterprise/crypto";
import { hybridWrapMarker, isHybridWrapMarker, packHybridOpticalPayload, unpackHybridOpticalPayload } from "../signal/private-flow";
import { openHybridCek, wrapHybridCek } from "../signal/hybrid-wrap";
import { AcousticSender, AcousticReceiver, estimateAcousticSeconds } from "./transfer";
import { acousticProfile, type AcousticProfileId } from "./profiles";

const AIRGAP_TTL_SECONDS = 24 * 3600;
/** Warn in UI above this size — acoustic is slow; point large files at the screen. */
export const ACOUSTIC_SIZE_WARN_BYTES = 256 * 1024;

export class AcousticError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcousticError";
  }
}

function broadcastObject(streamId: Uint8Array, oti: Uint8Array, manifestDigest: Uint8Array): { 1: Uint8Array; 2: Uint8Array; 3: Uint8Array } {
  return { 1: streamId, 2: oti, 3: manifestDigest };
}

/** Sender: Air-gap over sound after the reverse key code was scanned. */
export async function prepareAirgapAcousticStream(o: {
  files: readonly EnvelopeInput[];
  reverseKey: Extract<ParsedCode, { kind: "reverse-key" }>;
  senderKeys?: DeviceKeys;
  senderLabel: string;
  profile?: AcousticProfileId;
  hybrid?: { sender: Device; recipient: PublicDevice };
}): Promise<{ sender: AcousticSender; sas: string; transferId: Uint8Array; profile: AcousticProfileId }> {
  const rk = o.reverseKey;
  const profile: AcousticProfileId = o.profile ?? 0;
  acousticProfile(profile);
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
      mode: "sound",
      transferId,
      expires: Date.now() + AIRGAP_TTL_SECONDS * 1000,
    });
    bytes = packHybridOpticalPayload(sealed, { wrap: hybrid, sender: o.hybrid.sender.public });
  }
  const sender = new AcousticSender({
    envelope: bytes,
    profile,
    streamId,
    descriptor: {
      senderPublicKey: senderAgreement.publicKey,
      wrap,
      manifestPart: manifestPartOf(sealed).slice(),
      senderLabel: o.senderLabel,
    },
  });
  const sas = airgapSas(rk.nonce, streamId, rk.receiverPublicKey, senderAgreement.publicKey);
  return { sender, sas, transferId, profile };
}

/** Receiver SAS once the acoustic descriptor carrying the sender key has been decoded. */
export function airgapAcousticReceiverSas(receiver: AcousticReceiver, nonce: Uint8Array, receiverPublicKey: Uint8Array): string | null {
  const d = receiver.streamDescriptor;
  if (!d || !d.senderPublicKey) return null;
  return airgapSas(nonce, d.streamId, receiverPublicKey, d.senderPublicKey);
}

/** Sender: open Broadcast over sound. UI MUST warn that anyone who can hear it can receive. */
export async function prepareBroadcastAcousticStream(o: {
  files: readonly EnvelopeInput[];
  publisher?: BroadcastPublisher;
  profile?: AcousticProfileId;
}): Promise<{ sender: AcousticSender; transferId: Uint8Array; profile: AcousticProfileId }> {
  const profile: AcousticProfileId = o.profile ?? 0;
  acousticProfile(profile);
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
  const p = acousticProfile(profile);
  const otiBytes = encodeOti(planOtiForLength(bytes.length, p.symbolSize));
  const descriptor: ConstructorParameters<typeof AcousticSender>[0]["descriptor"] = {
    cek,
    manifestDigest,
    manifestPart,
  };
  if (o.publisher) {
    descriptor.publisherFingerprint = o.publisher.fingerprint;
    descriptor.publisherSigningKey = o.publisher.signing.publicKey;
    descriptor.signature = await signObject(o.publisher.signing, "broadcast", broadcastObject(streamId, otiBytes, manifestDigest));
  }
  const sender = new AcousticSender({ envelope: bytes, profile, streamId, descriptor, loop: true });
  return { sender, transferId, profile };
}

export interface OpenedAcoustic {
  manifest: Manifest;
  files: OpenedFile[];
  mode: "airgap" | "broadcast";
  publisher?: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean };
}

export interface OpenedAcousticStream {
  manifest: Manifest;
  mode: "airgap" | "broadcast";
  publisher?: { fingerprint: Uint8Array; signingKey: Uint8Array; signatureValid: boolean };
}

/**
 * Opens a completed acoustic Envelope straight into `sink` instead of materializing whole files (see
 * `openEnvelopeToSink`). The returned object carries no file bytes. Mobile receivers must use this — the
 * whole-file open peaks at ~2.5–3× the file size in RAM at completion, which iOS answers by terminating
 * the app.
 */
export async function openAcousticEnvelopeToSink(
  receiver: AcousticReceiver,
  o: { device?: DeviceKeys; expectedSenderAgreementKey?: Uint8Array; hybridRecipient?: Device },
  sink: ExtractSink,
): Promise<OpenedAcousticStream> {
  let envelope = receiver.result();
  const d = receiver.streamDescriptor;
  if (!envelope || !d) throw new AcousticError("the acoustic stream is not complete");
  if (d.cek) return openBroadcastToSink(envelope, d, sink);
  if (!d.wrap) throw new AcousticError("descriptor carries neither a wrap nor a content key");
  if (isHybridWrapMarker(d.wrap)) {
    if (!o.hybridRecipient) throw new AcousticError("incompatible-recipient");
    const unpacked = unpackHybridOpticalPayload(envelope);
    const cek = openHybridCek(o.hybridRecipient, unpacked.meta.sender, unpacked.meta.wrap, {
      mode: "sound",
      transferId: unpacked.meta.wrap.transferId,
      expires: unpacked.meta.wrap.expires,
    });
    const { manifest } = await openEnvelopeToSink(unpacked.envelope, cek, sink);
    cek.fill(0);
    return { manifest, mode: "airgap" };
  }
  if (!o.device) throw new AcousticError("an Air-gap transfer needs this device's keys to open");
  let cek: Uint8Array;
  try {
    cek = await unwrapKey(d.wrap, o.device.agreement, { kind: "airgap", streamId: d.streamId }, o.expectedSenderAgreementKey);
  } catch (e) {
    throw new AcousticError(`cannot unwrap the content key: ${(e as Error).message}`);
  }
  if (o.expectedSenderAgreementKey && d.senderPublicKey && !ctEqual(compress(d.senderPublicKey), compress(o.expectedSenderAgreementKey))) {
    throw new AcousticError("descriptor sender key does not match the pinned sender");
  }
  const { manifest } = await openEnvelopeToSink(envelope, cek, sink);
  return { manifest, mode: "airgap" };
}

async function openBroadcastToSink(envelope: Uint8Array, d: NonNullable<AcousticReceiver["streamDescriptor"]>, sink: ExtractSink): Promise<OpenedAcousticStream> {
  const cek = d.cek as Uint8Array;
  const { manifest } = await openEnvelopeToSink(envelope, cek, sink);
  if (!d.signature && !d.publisherSigningKey) return { manifest, mode: "broadcast" };
  const signingKey = d.publisherSigningKey ?? new Uint8Array(0);
  const fingerprint = d.publisherFingerprint ?? new Uint8Array(0);
  let valid = false;
  if (d.signature && d.publisherSigningKey && d.manifestDigest) {
    const digestOk = ctEqual(sha256(manifestPartOf(envelope)), d.manifestDigest);
    const sigOk = verifyObject(d.publisherSigningKey, "broadcast", broadcastObject(d.streamId, d.oti, d.manifestDigest), d.signature);
    const manifestOk = manifest.sender !== undefined && manifest.signature !== undefined && ctEqual(manifest.sender.signingPublicKey, d.publisherSigningKey);
    valid = digestOk && sigOk && manifestOk;
  }
  return { manifest, mode: "broadcast", publisher: { fingerprint, signingKey, signatureValid: valid } };
}

/**
 * Opens a completed acoustic Envelope (same crypto as optical). This materializes every file in memory;
 * prefer `openAcousticEnvelopeToSink` when the caller only stores the files (the phone must — see above).
 */
export async function openAcousticEnvelope(
  receiver: AcousticReceiver,
  o: { device?: DeviceKeys; expectedSenderAgreementKey?: Uint8Array },
): Promise<OpenedAcoustic> {
  const files: OpenedFile[] = [];
  let current: Uint8Array[] = [];
  const opened = await openAcousticEnvelopeToSink(receiver, o, {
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

export { estimateAcousticSeconds };
