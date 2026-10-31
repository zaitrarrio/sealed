import { describe, expect, it } from "vitest";
import { utf8 } from "../../src/bytes";
import { SoftwareAgreementKey, SoftwareSigningKey } from "../../src/crypto/keys";
import { randomBytes } from "../../src/crypto/primitives";
import { parseCode } from "../../src/protocol/codes";
import { LearnedTransferReceiver, airgapReceiverSas, createReverseKeyOffer, openOpticalEnvelope, prepareAirgapStream, prepareBroadcastStream, type FrameSender } from "../../src/facet/index";

const files = [
  { path: "notes/plan.txt", mediaType: "text/plain", size: 11, data: utf8("hello world") },
  { path: "data.bin", mediaType: "application/octet-stream", size: 400, data: randomBytes(400) },
];

function film(sender: FrameSender, receiver: LearnedTransferReceiver, max = 80): void {
  for (let i = 0; i < max && !receiver.facetProgress(i).complete; i++) {
    receiver.pushImage(sender.render(sender.next(), 560));
  }
}

describe("T5 sealed transfers", () => {
  it("broadcasts an envelope and opens it", async () => {
    const { sender } = await prepareBroadcastStream({ files, tier: 5 });
    const receiver = new LearnedTransferReceiver();
    film(sender, receiver);
    expect(receiver.facetProgress(1).complete).toBe(true);
    const opened = await openOpticalEnvelope(receiver, {});
    expect(opened.mode).toBe("broadcast");
    expect(opened.files[0]!.data).toEqual(utf8("hello world"));
    expect(opened.files[1]!.data).toEqual(files[1]!.data);
  });

  it("broadcasts a signed envelope and checks the publisher signature", async () => {
    const signing = new SoftwareSigningKey();
    const { sender } = await prepareBroadcastStream({
      files,
      tier: 5,
      publisher: { signing, fingerprint: randomBytes(32), label: "Desk" },
    });
    const receiver = new LearnedTransferReceiver();
    film(sender, receiver);
    const opened = await openOpticalEnvelope(receiver, {});
    expect(opened.publisher?.signatureValid).toBe(true);
  });

  it("air-gap seals to the receiver that offered T5", async () => {
    const receiverKeys = { agreement: new SoftwareAgreementKey(), signing: new SoftwareSigningKey() };
    const offer = createReverseKeyOffer("https://sealed.to", receiverKeys, "Phone", 5);
    const rk = parseCode(offer.code);
    if (rk.kind !== "reverse-key") throw new Error("expected reverse-key code");
    const { sender, sas } = await prepareAirgapStream({ files, reverseKey: rk, senderLabel: "Laptop" });
    expect(sender.tier).toBe(5);
    const receiver = new LearnedTransferReceiver();
    receiver.pushImage(sender.render(sender.next(), 560));
    expect(airgapReceiverSas(receiver, offer.nonce, receiverKeys.agreement.publicKey)).toBe(sas);
    film(sender, receiver);
    const opened = await openOpticalEnvelope(receiver, { device: receiverKeys });
    expect(opened.mode).toBe("airgap");
    expect(opened.files.map((f) => f.entry.path)).toEqual(["notes/plan.txt", "data.bin"]);
  });
});
