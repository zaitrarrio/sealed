/**
 * Streaming Envelope sealed with a hybrid-wrapped CEK. The payload format stays the
 * existing 1 MiB AES-GCM STREAM; only the key wrap changes for new private transfers.
 */
import { encode } from "../enterprise/crypto";
import type { Device, PublicDevice } from "../enterprise/crypto";
import { openEnvelopeToSink, sealEnvelope, type EnvelopeInput, type ExtractSink } from "../envelope/envelope";
import type { Manifest } from "../envelope/manifest";
import type { SigningKey } from "../crypto/keys";
import { randomBytes } from "../crypto/primitives";
import type { HybridWrap, SignalMode } from "./contracts";
import { openHybridCek, wrapHybridCek } from "./hybrid-wrap";
import { SIGNAL_PRIVATE_POLICY } from "./limits";

export interface HybridRecipient {
  device: PublicDevice;
  prekeyId?: string | null;
}

export interface SealedHybridFile {
  transferId: Uint8Array;
  envelope: Uint8Array;
  wraps: HybridWrap[];
  expires: number;
  manifest: Manifest;
}

export async function sealHybridFiles(opts: {
  files: readonly EnvelopeInput[];
  sender: Device;
  signing: SigningKey;
  recipients: readonly HybridRecipient[];
  mode: SignalMode;
  ttlSeconds: number;
  policy?: string;
  revision?: number;
  senderLabel?: string;
  senderFingerprint?: Uint8Array;
  now?: number;
}): Promise<SealedHybridFile> {
  if (opts.recipients.length === 0) throw new Error("incompatible-recipient");
  const now = opts.now ?? Date.now();
  const expires = now + opts.ttlSeconds * 1000;
  const transferId = randomBytes(16);
  const cek = randomBytes(32);
  try {
    const { bytes, manifest } = await sealEnvelope(opts.files, {
      transferId,
      cek,
      ttlSeconds: opts.ttlSeconds,
      now: Math.floor(now / 1000),
      pad: true,
      sender: {
        key: opts.signing,
        label: opts.senderLabel ?? "Sealed",
        ...(opts.senderFingerprint ? { fingerprint: opts.senderFingerprint } : {}),
      },
    });
    const wraps = opts.recipients.map((recipient) =>
      wrapHybridCek(opts.sender, recipient.device, cek, {
        mode: opts.mode,
        transferId,
        prekeyId: recipient.prekeyId ?? null,
        policy: opts.policy ?? SIGNAL_PRIVATE_POLICY,
        revision: opts.revision ?? 1,
        expires,
      }),
    );
    return { transferId, envelope: bytes, wraps, expires, manifest };
  } finally {
    cek.fill(0);
  }
}

export async function openHybridEnvelope(
  envelope: Uint8Array,
  wrap: HybridWrap,
  recipient: Device,
  sender: PublicDevice,
  ctx: Omit<import("./hybrid-wrap").HybridWrapContext, "expires"> & { expires?: number },
  sink: ExtractSink,
): Promise<Manifest> {
  const cek = openHybridCek(recipient, sender, wrap, { ...ctx, expires: wrap.expires });
  try {
    const { manifest } = await openEnvelopeToSink(envelope, cek, sink, {
      expectedTransferId: typeof ctx.transferId === "string" ? undefined : ctx.transferId,
    });
    return manifest;
  } finally {
    cek.fill(0);
  }
}

export function hybridTransferId(bytes: Uint8Array): string {
  return encode(bytes);
}
