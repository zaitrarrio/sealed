import { expect, it, vi } from "vitest";
import { toB64url } from "../../src/bytes";
import { SoftwareAgreementKey, SoftwareSigningKey } from "../../src/crypto/keys";
import { randomBytes } from "../../src/crypto/primitives";
import { cosignAddDevice, createIdentity, makeLink, verifyChain } from "../../src/identity/sigchain";
import { RelayClient, RelayError } from "../../src/protocol/client";
import { signHybridAssociation } from "../../src/protocol/hybrid-association";
import { checkHybridMembership, hybridForSigner, resolveHybridSender, verifyHybridTargets } from "../../src/protocol/hybrid-targets";
import { hybridInboxItem, sendToContact } from "../../src/protocol/paired";
import { createHybridDevice, generateHybridPrekey } from "../../src/signal/hybrid-device";
import { hybridWrapFromB64, openHybridCek } from "../../src/signal/hybrid-wrap";

function device() {
  return { signing: new SoftwareSigningKey(), agreement: new SoftwareAgreementKey(), hybrid: createHybridDevice() };
}

async function account() {
  const a = device(), b = device();
  const genesis = await createIdentity({
    signing: a.signing, agreementPublicKey: a.agreement.publicKey, protection: "software", label: "Browser",
  });
  const add = { type: "add_device", signingPublicKey: b.signing.publicKey, agreementPublicKey: b.agreement.publicKey,
    protection: "software", label: "Phone" } as const;
  const link = await makeLink(genesis.state, a.signing, { ...add, cosig: await cosignAddDevice(b.signing, add) });
  const links = [genesis.link, link];
  const chain = verifyChain(links);
  const fp = toB64url(chain.fingerprint);
  const bindings = await Promise.all([a, b].map(d => signHybridAssociation(fp, d.signing, d.hybrid.public)));
  return { a, b, links, chain, bindings, fp };
}

it("selects the actual Live responder independent of order while retaining the original device pin", async () => {
  const { chain, a, b, bindings } = await account();
  const orders = [bindings, [...bindings].reverse()];
  for (const devices of orders) {
    const targets = verifyHybridTargets(chain, devices, a.hybrid.public.id);
    expect(hybridForSigner(targets, b.signing.publicKey)).toEqual(b.hybrid.public);
    expect(hybridForSigner(targets, a.signing.publicKey)).toEqual(a.hybrid.public);
  }
  expect(() => verifyHybridTargets(chain, bindings.slice(1), a.hybrid.public.id)).toThrow(/paired device/);
  expect(() => verifyHybridTargets(chain, [bindings[0]!, bindings[0]!])).toThrow(/duplicate/);
  expect(() => verifyHybridTargets(chain, [{ ...bindings[0]!, hybrid_device: b.hybrid.public }])).toThrow(/association/);
  expect(() => verifyHybridTargets(chain, [{ ...bindings[0]!, fp: toB64url(randomBytes(32)) }])).toThrow();
});

it("blocks revoked siblings, stale membership and mismatched mailbox or manifest signers", async () => {
  const { chain, a, b, links, bindings } = await account();
  const revoked = await makeLink(chain, a.signing, { type: "revoke_device", signingPublicKey: b.signing.publicKey, reason: "lost" });
  const current = [...links, revoked];
  expect(() => verifyHybridTargets(verifyChain(current), bindings)).toThrow(/revoked/);
  await expect(checkHybridMembership({ getChain: async () => ({ links: current, headSeq: 2 }) }, chain)).rejects.toThrow(/changed/);
  const client = { lookupHybridDevices: async () => ({ devices: bindings }), lookupHybridDevice: vi.fn() };
  const received = await resolveHybridSender(client, chain, b.hybrid.public.id, a.hybrid.public.id, bindings[1]!.signer);
  expect(received.signingPublicKey).toEqual(b.signing.publicKey);
  await expect(resolveHybridSender(client, chain, b.hybrid.public.id, a.hybrid.public.id, bindings[0]!.signer)).rejects.toThrow();
  expect(client.lookupHybridDevice).not.toHaveBeenCalled();
});

it("keeps legacy mail readable without silently downgrading a signed row", async () => {
  const { a, b, chain, bindings } = await account();
  const client = { lookupHybridDevices: async () => { throw new RelayError(404, "not_found", "v2"); },
    lookupHybridDevice: async () => ({ hybrid_device: a.hybrid.public }) };
  expect((await resolveHybridSender(client, chain, a.hybrid.public.id, a.hybrid.public.id)).device).toEqual(a.hybrid.public);
  await expect(resolveHybridSender(client, chain, a.hybrid.public.id, b.hybrid.public.id)).rejects.toThrow();
  await expect(resolveHybridSender(client, chain, a.hybrid.public.id, undefined, bindings[0]!.signer)).rejects.toThrow();
  expect(hybridInboxItem({ transfer_id: "a", sender_device: bindings[0]!.signer, sender_fp: bindings[0]!.fp,
    device: b.hybrid.public.id, prekey_id: null, wrap: "w", expires_at: 5, created_at: 2 }, 4))
    .toMatchObject({ hybridTarget: b.hybrid.public.id, sender_device: bindings[0]!.signer, created_at: 2 });
});

it("delivers one authenticated envelope to both contact devices and the sender's sibling, excluding the origin", async () => {
  const self = await account(), peer = await account();
  const client = new RelayClient({ baseUrl: "https://example.invalid", fetch: async () => { throw Error("unexpected request"); } });
  const id = toB64url(randomBytes(16));
  const lookup = vi.spyOn(client, "lookupHybridDevices").mockImplementation(async fp => ({
    devices: fp === self.fp ? self.bindings : peer.bindings,
  }));
  vi.spyOn(client, "getChain").mockImplementation(async fp => ({
    links: toB64url(fp) === self.fp ? self.links : peer.links, headSeq: 1,
  }));
  const create = vi.spyOn(client, "createTransfer").mockResolvedValue({ transfer_id: id, expires_at: 1, upload_token: "", events_url: "" });
  vi.spyOn(client, "uploadManifest").mockResolvedValue();
  vi.spyOn(client, "uploadPadding").mockResolvedValue();
  vi.spyOn(client, "uploadSegment").mockResolvedValue();
  vi.spyOn(client, "finalize").mockResolvedValue({ ok: true });
  vi.spyOn(client, "cancelTransfer").mockResolvedValue({ ok: true });
  const once = generateHybridPrekey(peer.b.hybrid);
  const claim = vi.spyOn(client, "claimHybridPrekeys").mockImplementation(async (_fp, device) => {
    if (device === peer.b.hybrid.public.id) return { device, prekey: once.public };
    throw new RelayError(404, "not_found", "empty pool");
  });
  const deliver = vi.spyOn(client, "deliverHybrid").mockResolvedValue({});
  const args = {
    client, self: self.chain, recipient: peer.chain,
    sender: { keys: self.a, label: "Browser", fingerprint: self.chain.fingerprint },
    hybrid: { sender: self.a.hybrid, recipientPin: peer.a.hybrid.public.id },
    files: [{ path: "proof.txt", mediaType: "text/plain", data: new Uint8Array([11]), size: 1 }],
  };
  const sent = await sendToContact(args);
  expect(sent.recipients).toBe(3);
  expect(deliver.mock.calls.map(([fp, transfer, wraps]) => [fp, transfer, wraps.length])).toEqual([[peer.fp, id, 2], [self.fp, id, 1]]);
  const wraps = deliver.mock.calls.flatMap(([, , items]) => items);
  expect(wraps.map(w => w.device)).toEqual([peer.a.hybrid.public.id, peer.b.hybrid.public.id, self.b.hybrid.public.id]);
  const openers = [peer.a.hybrid, once.secret.device, self.b.hybrid];
  for (const [i, row] of wraps.entries()) {
    const wrap = hybridWrapFromB64(row.wrap);
    const context = { mode: "paired" as const, transferId: id, expires: wrap.expires, prekeyId: row.prekey_id };
    expect(openHybridCek(openers[i]!, self.a.hybrid.public, wrap, context)).toEqual(sent.cek);
    expect(() => openHybridCek(openers[(i + 1) % 3]!, self.a.hybrid.public, wrap, context)).toThrow();
    expect(claim.mock.calls[i]![1]).toBe(row.device);
  }
  expect(wraps[1]!.prekey_id).toBe(once.public.id);
  claim.mockResolvedValueOnce({ device: peer.b.hybrid.public.id, prekey: once.public });
  await expect(sendToContact(args)).rejects.toThrow(/another device/);
  expect(deliver).toHaveBeenCalledTimes(2);
  lookup.mockResolvedValueOnce({ devices: peer.bindings.slice(0, 1) });
  await expect(sendToContact(args)).rejects.toThrow(/missing/);
  expect(create).toHaveBeenCalledTimes(2);
});
