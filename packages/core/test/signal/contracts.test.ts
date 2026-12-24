import { describe, expect, it } from "vitest";
import { SoftwareSigningKey, randomBytes, toB64url } from "../../src/index";
import { newDevice } from "../../src/enterprise/crypto";
import { invitationCode, parseCode } from "../../src/protocol/codes";
import {
  CLASSICAL_WRAP_BYTES,
  DEFAULT_PLACEMENT,
  HYBRID_WRAP_JSON_BYTES,
  QR_VERSION40_BINARY_BYTES,
  T0_QR_SYMBOL_BYTES,
  ACOUSTIC_A0_PAYLOAD_BYTES,
  ML_KEM_1024_CIPHERTEXT_BYTES,
  bindHybridDevice,
  canAuthorize,
  canRelease,
  chunkSizeForTransport,
  createInvitation,
  createPersonalLibrary,
  createSharedLibrary,
  defaultDestinations,
  encodeAssistedControl,
  encodeHybridWrap,
  encodePlacement,
  fastProfileEligible,
  fragmentHybridMetadata,
  generateHybridPrekey,
  hybridOfferFitsSingleQr,
  hybridWrapNeedsMultiFrame,
  invitationSecretMatches,
  normalizeAddress,
  decodeHybridWrap,
  openHybridCek,
  openHybridEnvelope,
  refuseHandledPackage,
  refuseInactiveDevice,
  rememberHandledPackage,
  openPersonalFile,
  parseOpenedLibrary,
  placementCounts,
  reassembleHybridMetadata,
  packPlacedObjects,
  unpackPlacedObjects,
  recoverPlacement,
  refuseClassicalCopy,
  searchLibrary,
  sealHybridFiles,
  transitionInvitation,
  verifyHybridBinding,
  verifyHybridPrekey,
  wrapHybridCek,
  recipientFromPrekey,
  openerFromPrekey,
} from "../../src/signal";
import { openVault, requestVault, voteVault } from "../../src/enterprise/vault";

const sender = newDevice();
const recipient = newDevice();
const signing = new SoftwareSigningKey();

describe("packet-size proofs", () => {
  it("proves a hybrid wrap exceeds classical 1024-byte wraps and still fits the v2 budget", () => {
    const wrap = wrapHybridCek(sender, recipient.public, randomBytes(32), {
      mode: "direct",
      transferId: randomBytes(16),
      expires: Date.now() + 60_000,
    });
    const encoded = encodeHybridWrap(wrap);
    expect(ML_KEM_1024_CIPHERTEXT_BYTES).toBe(1568);
    expect(encoded.length).toBeGreaterThan(CLASSICAL_WRAP_BYTES);
    expect(encoded.length).toBeLessThanOrEqual(HYBRID_WRAP_JSON_BYTES);
    expect(encoded.length).toBeGreaterThan(T0_QR_SYMBOL_BYTES);
    expect(hybridWrapNeedsMultiFrame(encoded.length)).toBe(true);
    expect(hybridOfferFitsSingleQr(encoded.length)).toBe(false);
    expect(chunkSizeForTransport("acoustic-a0")).toBeLessThan(ACOUSTIC_A0_PAYLOAD_BYTES);
    expect(QR_VERSION40_BINARY_BYTES).toBe(2953);
  });

  it("fragments hybrid metadata across optical and acoustic packets and reassembles it", () => {
    const wrap = encodeHybridWrap(
      wrapHybridCek(sender, recipient.public, randomBytes(32), {
        mode: "airgap",
        transferId: randomBytes(16),
        expires: Date.now() + 60_000,
      }),
    );
    for (const kind of ["qr", "facet-t0", "acoustic-a0"] as const) {
      const frames = fragmentHybridMetadata(wrap, chunkSizeForTransport(kind));
      expect(frames.length).toBeGreaterThan(1);
      expect(reassembleHybridMetadata(frames)).toEqual(wrap);
    }
  });
});

describe("hybrid envelope and prekeys", () => {
  it("seals a streaming envelope to a bound recipient and opens exact bytes", async () => {
    const binding = bindHybridDevice(recipient, "browser");
    verifyHybridBinding(binding);
    const payload = utf8("signal private file");
    const sealed = await sealHybridFiles({
      files: [{ path: "note.txt", mediaType: "text/plain", size: payload.length, data: payload }],
      sender,
      signing,
      recipients: [{ device: recipient.public }],
      mode: "paired",
      ttlSeconds: 3600,
      senderLabel: "Ana",
    });
    const opened: Uint8Array[] = [];
    await openHybridEnvelope(
      sealed.envelope,
      sealed.wraps[0]!,
      recipient,
      sender.public,
      { mode: "paired", transferId: sealed.transferId },
      { onFileData: (_e, chunk) => void opened.push(chunk.slice()) },
    );
    expect(concat(opened)).toEqual(payload);
  });

  it("opens a one-time hybrid prekey and rejects a classical copy of the same key", () => {
    const prekey = generateHybridPrekey(recipient);
    verifyHybridPrekey(recipient.public, prekey.public);
    const view = recipientFromPrekey(recipient.public, prekey.public);
    const cek = randomBytes(32);
    const wrap = wrapHybridCek(sender, view, cek, {
      mode: "paired",
      transferId: randomBytes(16),
      prekeyId: prekey.public.id,
      expires: Date.now() + 60_000,
    });
    const opener = openerFromPrekey(recipient, prekey.secret, prekey.public);
    expect(openHybridCek(opener, sender.public, wrap, {
      mode: "paired",
      transferId: wrap.transferId,
      prekeyId: prekey.public.id,
      expires: wrap.expires,
    })).toEqual(cek);
    expect(() => refuseClassicalCopy(new Uint8Array(200))).toThrow(/classical-copy-refused/);
  });

  it("rejects a mismatched recipient, a classical downgrade and a replayed package", () => {
    const cek = randomBytes(32);
    const wrap = wrapHybridCek(sender, recipient.public, cek, {
      mode: "paired",
      transferId: randomBytes(16),
      expires: Date.now() + 60_000,
    });
    expect(() => openHybridCek(sender, sender.public, wrap, {
      mode: "paired",
      transferId: wrap.transferId,
      expires: wrap.expires,
    })).toThrow(/wrong-recipient/);
    expect(() => decodeHybridWrap(utf8(JSON.stringify({ ...wrap, suite: "classical-v1" })))).toThrow(/downgrade/);
    expect(() => refuseHandledPackage([wrap.transferId], wrap.transferId)).toThrow(/replay/);
    expect(rememberHandledPackage([], wrap.transferId)).toEqual([wrap.transferId]);
    expect(() => refuseInactiveDevice(false)).toThrow(/revoked-device/);
  });
});

describe("invitations and directory", () => {
  it("normalizes exact addresses and never treats an invitation as vault access", () => {
    expect(normalizeAddress("Ada_Lovelace")).toBe("@ada_lovelace");
    const created = createInvitation(sender, { toAddress: "@ada_lovelace", note: "Review the draft" });
    expect(created.record.toAddress).toBe("@ada_lovelace");
    expect(invitationSecretMatches(created.record, created.secret)).toBe(true);
    const declined = transitionInvitation(created.record, "declined");
    expect(declined.state).toBe("declined");
    const code = invitationCode("https://sealed.to", created.record.id, fromB64(created.secret));
    const parsed = parseCode(code, ["https://sealed.to"]);
    expect(parsed.kind).toBe("invite");
  });

  it("packs stored transfer objects so recovery can restore each key", () => {
    const packed = packPlacedObjects([
      { key: "t/abc/s/0", bytes: new Uint8Array([1, 2, 3]) },
      { key: "t/abc/manifest", bytes: new Uint8Array([9, 8]) },
    ]);
    const objects = unpackPlacedObjects(packed);
    expect(objects.map((o) => o.key)).toEqual(["t/abc/manifest", "t/abc/s/0"]);
    expect(objects[1]!.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("placement and vault independence", () => {
  it("recovers ciphertext from any 2 of 3 independent shards and refuses one failure domain", () => {
    const ciphertext = randomBytes(5000);
    const dest = defaultDestinations({ siteA: "site-a", siteB: "site-b", deviceDomain: "device-1" });
    const placed = encodePlacement(ciphertext, dest, {
      transferId: toB64url(randomBytes(16)),
      accessExpires: Math.floor(Date.now() / 1000) + 86400,
    });
    expect(placed.manifest.k).toBe(DEFAULT_PLACEMENT.k);
    const recovered = recoverPlacement(placed.manifest, [
      { index: 0, bytes: placed.shards[0]! },
      { index: 2, bytes: placed.shards[2]! },
    ]);
    expect(recovered).toEqual(ciphertext);
    expect(() => recoverPlacement(placed.manifest, [{ index: 0, bytes: placed.shards[0]! }])).toThrow(/insufficient-shards/);
    expect(placementCounts(placed.manifest, [0, 2]).have).toBe(2);
    expect(() =>
      encodePlacement(ciphertext, [
        { kind: "site", domain: "one-bucket" },
        { kind: "site", domain: "one-bucket" },
        { kind: "device", domain: "device-1" },
      ], { transferId: "t", accessExpires: 1 }),
    ).toThrow(/placement-domain/);
  });

  it("keeps storage recovery independent from custodian approval", async () => {
    const owner = newDevice();
    const a = newDevice();
    const b = newDevice();
    const files = [{ path: "docs/report.txt", mediaType: "text/plain", bytes: utf8("quarterly") }];
    const personal = await createPersonalLibrary(owner, files);
    expect(searchLibrary(personal.library, "report")).toHaveLength(1);
    expect(openPersonalFile(owner, personal.library, personal.files[0]!)).toEqual(files[0]!.bytes);

    const shared = await createSharedLibrary(owner, [owner.public, a.public, b.public], 2, files);
    const request = requestVault(shared.vault, a, "Read the quarterly note");
    const votes = [voteVault(shared.vault, request, a.public, owner, true), voteVault(shared.vault, request, a.public, a, true)];
    const opened = await openVault(shared.vault, request, a, votes);
    expect(parseOpenedLibrary(opened)[0]!.bytes).toEqual(files[0]!.bytes);

    expect(canRelease({ storageHave: 2, storageNeed: 2, storageTotal: 3, approvalsHave: 1, approvalsNeed: 2, ownerRequired: false, ownerPresent: true }).ok).toBe(false);
    expect(canRelease({ storageHave: 1, storageNeed: 2, storageTotal: 3, approvalsHave: 2, approvalsNeed: 2, ownerRequired: false, ownerPresent: true }).ok).toBe(false);
    expect(canRelease({ storageHave: 2, storageNeed: 2, storageTotal: 3, approvalsHave: 3, approvalsNeed: 3, ownerRequired: true, ownerPresent: false })).toEqual({
      ok: false,
      reason: "missing-owner",
    });
    expect(canAuthorize({ storageHave: 0, storageNeed: 2, storageTotal: 3, approvalsHave: 2, approvalsNeed: 2, ownerRequired: false, ownerPresent: true }).ok).toBe(true);
  });
});

describe("optical policy", () => {
  it("keeps Fast eligibility and assisted mode separate from Air-gap", () => {
    expect(fastProfileEligible({ projectedPx: 800, cameraFps: 30 })).toBe(true);
    expect(fastProfileEligible({ projectedPx: 200, cameraFps: 30 })).toBe(false);
    expect(() => encodeAssistedControl({ kind: "complete", digest: "x" }, false, false)).toThrow(/opt-in/);
    expect(() => encodeAssistedControl({ kind: "pace", missing: [1], window: 4 }, true, true)).toThrow(/Air-gap/);
    expect(encodeAssistedControl({ kind: "pace", missing: [1], window: 4 }, true, false).length).toBeGreaterThan(0);
  });
});

describe("hybrid air-gap interoperability", () => {
  it("packs a hybrid wrap into the optical payload and opens exact bytes", { timeout: 120_000 }, async () => {
    const { SoftwareAgreementKey, SoftwareSigningKey } = await import("../../src/crypto/keys");
    const { createReverseKeyOffer, FacetReceiver, openOpticalEnvelope, prepareAirgapStream } = await import("../../src/facet/index");
    const { parseCode } = await import("../../src/protocol/codes");
    const { createHybridDevice } = await import("../../src/signal/hybrid-device");
    const { hybridDeviceOfferFrames, hybridOfferCode, mergeHybridOfferFrames, packHybridOpticalPayload, unpackHybridOpticalPayload } = await import("../../src/signal/private-flow");
    const receiverKeys = { agreement: new SoftwareAgreementKey(), signing: new SoftwareSigningKey() };
    const offer = createReverseKeyOffer("https://sealed.to", receiverKeys, "Offline phone", 0);
    const rk = parseCode(offer.code);
    if (rk.kind !== "reverse-key") throw new Error("expected reverse-key");
    const sender = createHybridDevice();
    const recipient = createHybridDevice();
    const payload = utf8("hybrid airgap");
    const { sender: stream } = await prepareAirgapStream({
      files: [{ path: "note.txt", mediaType: "text/plain", size: payload.length, data: payload }],
      reverseKey: rk,
      senderLabel: "Laptop",
      hybrid: { sender, recipient: recipient.public },
    });
    const receiver = new FacetReceiver();
    for (let i = 0; i < 200 && !receiver.progress.complete; i++) receiver.push(stream.render(stream.next(), 900));
    expect(receiver.progress.complete).toBe(true);
    await expect(openOpticalEnvelope(receiver, { device: receiverKeys })).rejects.toThrow(/incompatible-recipient/);
    const opened = await openOpticalEnvelope(receiver, { hybridRecipient: recipient });
    expect(opened.files[0]!.data).toEqual(payload);

    const packed = packHybridOpticalPayload(payload, {
      wrap: (await import("../../src/signal/hybrid-wrap")).wrapHybridCek(sender, recipient.public, randomBytes(32), { mode: "airgap", transferId: randomBytes(16), expires: Date.now() + 1000 }),
      sender: sender.public,
    });
    expect(unpackHybridOpticalPayload(packed).envelope).toEqual(payload);

    let frames: import("../../src/signal/optical-hybrid").HybridOfferFrame[] = [];
    let device = null as typeof recipient.public | null;
    for (const frame of hybridDeviceOfferFrames(recipient.public, "qr")) {
      const parsed = parseCode(hybridOfferCode("https://sealed.to", frame), ["https://sealed.to"]);
      expect(parsed.kind).toBe("hybrid-offer");
      if (parsed.kind !== "hybrid-offer") throw new Error("offer");
      const next = mergeHybridOfferFrames(frames, parsed.frame);
      frames = next.frames;
      device = next.device;
    }
    expect(device?.id).toBe(recipient.public.id);
  });
});

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function fromB64(s: string): Uint8Array {
  return Uint8Array.from(Buffer.from(s, "base64url"));
}
