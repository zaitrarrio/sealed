import { describe, expect, it } from "vitest";
import { randomBytes } from "../../src/crypto/primitives";
import { SoftwareAgreementKey, SoftwareSigningKey } from "../../src/crypto/keys";
import { parseCode } from "../../src/protocol/codes";
import { utf8 } from "../../src/bytes";
import {
  FacetReceiver,
  createReverseKeyOffer,
  openOpticalEnvelope,
  openOpticalEnvelopeToSink,
  prepareAirgapStream,
  prepareBroadcastStream,
  type FacetSender,
} from "../../src/facet/index";
import type { ExtractSink } from "../../src/envelope/envelope";

/** Feeds rendered frames straight to the receiver (the camera channel is covered by roundtrip.test.ts). */
function stream(sender: FacetSender, receiver: FacetReceiver, max = 120): void {
  for (let i = 0; i < max && !receiver.progress.complete; i++) receiver.push(sender.render(sender.next(), 900));
}

/** Collects streamed bytes without joining them into a whole file. */
function recordingSink() {
  const parts: Uint8Array[] = [];
  let maxChunk = 0;
  const sink: ExtractSink = {
    onFileData: (_entry, chunk) => {
      maxChunk = Math.max(maxChunk, chunk.length);
      parts.push(chunk.slice());
    },
  };
  return { sink, parts, get maxChunk() { return maxChunk; } };
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const keys = () => ({ agreement: new SoftwareAgreementKey(), signing: new SoftwareSigningKey() });
const files = [
  { path: "notes/plan.txt", mediaType: "text/plain", size: 11, data: utf8("hello world") },
  { path: "data.bin", mediaType: "application/octet-stream", size: 9_000, data: randomBytes(9_000) },
];

describe("openOpticalEnvelopeToSink", () => {
  it("air-gap: streams the same bytes as the whole-file open and returns no file bytes", { timeout: 120_000 }, async () => {
    const receiverKeys = keys();
    const offer = createReverseKeyOffer("https://sealed.to", receiverKeys, "Offline phone", 1);
    const rk = parseCode(offer.code);
    if (rk.kind !== "reverse-key") throw new Error("expected reverse-key code");
    const { sender } = await prepareAirgapStream({ files, reverseKey: rk, senderLabel: "Laptop" });
    const receiver = new FacetReceiver();
    stream(sender, receiver);
    expect(receiver.progress.complete).toBe(true);

    const whole = await openOpticalEnvelope(receiver, { device: receiverKeys });
    const rec = recordingSink();
    const streamed = await openOpticalEnvelopeToSink(receiver, { device: receiverKeys }, rec.sink);
    expect("files" in streamed).toBe(false);
    expect(streamed.mode).toBe("airgap");
    expect(streamed.manifest).toEqual(whole.manifest);
    expect(join(rec.parts)).toEqual(join(whole.files.map((f) => f.data)));
  });

  it("broadcast: streams the same bytes and reports the publisher verdict", { timeout: 120_000 }, async () => {
    const publisher = { signing: new SoftwareSigningKey(), fingerprint: randomBytes(32), label: "Library" };
    const { sender } = await prepareBroadcastStream({ files, tier: 1, publisher });
    const receiver = new FacetReceiver();
    stream(sender, receiver);
    expect(receiver.progress.complete).toBe(true);

    const whole = await openOpticalEnvelope(receiver, {});
    const rec = recordingSink();
    const streamed = await openOpticalEnvelopeToSink(receiver, {}, rec.sink);
    expect("files" in streamed).toBe(false);
    expect(streamed.mode).toBe("broadcast");
    expect(streamed.publisher?.signatureValid).toBe(true);
    expect(streamed.publisher?.signatureValid).toBe(whole.publisher?.signatureValid);
    expect(join(rec.parts)).toEqual(join(whole.files.map((f) => f.data)));
  });
});
