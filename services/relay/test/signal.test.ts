import {
  PLACEMENT_QUOTA_BYTES,
  SignalPaths,
  approveNewDevice,
  createAddDeviceOffer,
  createHybridDevice,
  createInvitation,
  defaultDestinations,
  encodeHybridWrap,
  encodePlacement,
  makeLink,
  parseCode,
  randomBytes,
  toB64url,
  wrapHybridCek,
} from "@sealed/core";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { client, makeDevice, makeIdentity, workerFetch, type TestIdentity } from "./helpers";

describe("Signal relay", () => {
  it("registers an exact address, stores a durable invitation, and delivers a hybrid wrap", async () => {
    const sender = await makeIdentity("browser", "Sender");
    const recipient = await makeIdentity("browser", "Recipient");
    const hybridSender = createHybridDevice();
    const hybridRecipient = createHybridDevice();
    await sender.client.publishHybridDevice(sender.fp, hybridSender.public);
    await recipient.client.publishHybridDevice(recipient.fp, hybridRecipient.public);

    const put = await signed(recipient, "PUT", SignalPaths.myDirectory(), {
      address: "@ada_lovelace",
      discoverable: true,
      hybrid_device: hybridRecipient.public,
    });
    expect(put.status).toBe(200);

    const lookup = await signed(sender, "GET", "/v2/directory/@ada_lovelace");
    expect(lookup.status).toBe(200);
    expect(((await lookup.json()) as { fingerprint: string }).fingerprint).toBe(recipient.fp);

    const invite = createInvitation(hybridSender, { toAddress: "@ada_lovelace", note: "Pair when you can" });
    const created = await signed(sender, "POST", SignalPaths.invitations(), { record: invite.record });
    expect(created.status).toBe(201);

    const inbox = await signed(recipient, "GET", SignalPaths.invitationInbox());
    expect(inbox.status).toBe(200);
    const listed = (await inbox.json()) as { invitations: { id: string }[] };
    expect(listed.invitations.some((i) => i.id === invite.record.id)).toBe(true);

    const paired = await sender.client.createTransfer({ mode: "paired", size_bucket: 65536, segments: 1, ttl_seconds: 3600 });
    const wrap = wrapHybridCek(hybridSender, hybridRecipient.public, randomBytes(32), {
      mode: "paired",
      transferId: paired.transfer_id,
      expires: Date.now() + 60_000,
    });
    const delivered = await signed(sender, "POST", SignalPaths.hybridMailbox(recipient.fp), {
      transfer_id: paired.transfer_id,
      wraps: [{ device: hybridRecipient.public.id, prekey_id: null, wrap: toB64url(encodeHybridWrap(wrap)) }],
    });
    expect(delivered.status).toBe(200);
    const mailbox = await signed(recipient, "GET", SignalPaths.myHybridMailbox());
    const items = ((await mailbox.json()) as { items: { wrap: string }[] }).items;
    expect(items).toHaveLength(1);
    const acked = await signed(recipient, "DELETE", SignalPaths.myHybridMailboxItem(paired.transfer_id));
    expect(acked.status).toBe(200);
    const after = await signed(recipient, "GET", SignalPaths.myHybridMailbox());
    expect(((await after.json()) as { items: unknown[] }).items).toHaveLength(0);
  });

  it("places shards on two sites and recovers ciphertext after one site is omitted from the fetch set", async () => {
    const sender = await makeIdentity("browser", "Shard owner");
    const ciphertext = randomBytes(3000);
    const transferId = toB64url(randomBytes(16));
    const placed = encodePlacement(ciphertext, defaultDestinations({ siteA: "site-a", siteB: "site-b", deviceDomain: "device-1" }), {
      transferId,
      accessExpires: Math.floor(Date.now() / 1000) + 3600,
    });
    const created = await signed(sender, "POST", SignalPaths.placements(), {
      transfer_id: transferId,
      manifest: placed.manifest,
      k: placed.manifest.k,
      n: placed.manifest.n,
      access_expires: placed.manifest.accessExpires,
    });
    expect(created.status).toBe(201);
    for (let slot = 1; slot < placed.shards.length; slot++) {
      const put = await signedBytes(sender, "PUT", SignalPaths.shard(transferId, slot), placed.shards[slot]!);
      expect(put.status).toBe(200);
    }
    const recover = await signed(sender, "POST", `${SignalPaths.placement(transferId)}/recover`);
    expect(recover.status).toBe(200);
    expect(new Uint8Array(await recover.arrayBuffer())).toEqual(ciphertext);

    const refused = await signed(sender, "POST", SignalPaths.placeFromTransfer(transferId), { device_consent: false });
    expect(refused.status).toBe(403);
  });

  it("refuses recovery after an interrupted shard write, then recovers after repair", async () => {
    const sender = await makeIdentity("browser", "Interrupted");
    const ciphertext = randomBytes(3000);
    const transferId = toB64url(randomBytes(16));
    const placed = encodePlacement(ciphertext, defaultDestinations({ siteA: "site-a", siteB: "site-b", deviceDomain: "device-1" }), {
      transferId,
      accessExpires: Math.floor(Date.now() / 1000) + 3600,
    });
    const created = await signed(sender, "POST", SignalPaths.placements(), {
      transfer_id: transferId,
      manifest: placed.manifest,
      k: placed.manifest.k,
      n: placed.manifest.n,
      access_expires: placed.manifest.accessExpires,
    });
    expect(created.status).toBe(201);
    const put = await signedBytes(sender, "PUT", SignalPaths.shard(transferId, 0), placed.shards[0]!);
    expect(put.status).toBe(200);
    const recover = await signed(sender, "POST", `${SignalPaths.placement(transferId)}/recover`);
    expect(recover.status).toBe(409);
    for (let slot = 1; slot < placed.shards.length; slot++) {
      expect((await signedBytes(sender, "PUT", SignalPaths.shard(transferId, slot), placed.shards[slot]!)).status).toBe(200);
    }
    const repaired = await signed(sender, "POST", SignalPaths.repairPlacement(transferId));
    expect(repaired.status).toBe(200);
    const after = await signed(sender, "POST", `${SignalPaths.placement(transferId)}/recover`);
    expect(after.status).toBe(200);
    expect(new Uint8Array(await after.arrayBuffer())).toEqual(ciphertext);
  });

  it("refuses a new placement when the owner is over quota", async () => {
    const sender = await makeIdentity("browser", "Quota");
    const ciphertext = randomBytes(1200);
    const transferId = toB64url(randomBytes(16));
    const placed = encodePlacement(ciphertext, defaultDestinations({ siteA: "site-a", siteB: "site-b", deviceDomain: "device-q" }), {
      transferId,
      accessExpires: Math.floor(Date.now() / 1000) + 3600,
    });
    expect((await signed(sender, "POST", SignalPaths.placements(), {
      transfer_id: transferId,
      manifest: placed.manifest,
      k: placed.manifest.k,
      n: placed.manifest.n,
      access_expires: placed.manifest.accessExpires,
    })).status).toBe(201);
    await env.DB.prepare("UPDATE shards SET bytes = ? WHERE transfer_id = ?").bind(PLACEMENT_QUOTA_BYTES + 1, transferId).run();
    const nextId = toB64url(randomBytes(16));
    const next = encodePlacement(ciphertext, defaultDestinations({ siteA: "site-a", siteB: "site-b", deviceDomain: "device-q2" }), {
      transferId: nextId,
      accessExpires: Math.floor(Date.now() / 1000) + 3600,
    });
    const over = await signed(sender, "POST", SignalPaths.placements(), {
      transfer_id: nextId,
      manifest: next.manifest,
      k: next.manifest.k,
      n: next.manifest.n,
      access_expires: next.manifest.accessExpires,
    });
    expect(over.status).toBe(403);
  });

  it("refuses hybrid mailbox access from a revoked device", async () => {
    const recipient = await makeIdentity("browser", "Revoke");
    const second = await addSecondDevice(recipient);
    const sender = await makeIdentity("browser", "Sender revoke");
    const hybridSender = createHybridDevice();
    const hybridRecipient = createHybridDevice();
    await sender.client.publishHybridDevice(sender.fp, hybridSender.public);
    await recipient.client.publishHybridDevice(recipient.fp, hybridRecipient.public);
    const paired = await sender.client.createTransfer({ mode: "paired", size_bucket: 65536, segments: 1, ttl_seconds: 3600 });
    const wrap = wrapHybridCek(hybridSender, hybridRecipient.public, randomBytes(32), {
      mode: "paired",
      transferId: paired.transfer_id,
      expires: Date.now() + 60_000,
    });
    expect((await signed(sender, "POST", SignalPaths.hybridMailbox(recipient.fp), {
      transfer_id: paired.transfer_id,
      wraps: [{ device: hybridRecipient.public.id, prekey_id: null, wrap: toB64url(encodeHybridWrap(wrap)) }],
    })).status).toBe(200);
    expect((await signed(second, "GET", SignalPaths.myHybridMailbox())).status).toBe(200);
    const revoke = await makeLink(recipient.state, recipient.device.signing, {
      type: "revoke_device",
      signingPublicKey: second.device.signing.publicKey,
      reason: "lost",
    });
    await recipient.client.appendLinks([revoke]);
    expect((await signed(second, "GET", SignalPaths.myHybridMailbox())).status).toBe(401);
  });

  it("stores opt-in assisted control without file bytes", async () => {
    const device = await makeIdentity("browser", "Assist");
    const put = await signed(device, "PUT", SignalPaths.assist("stream-1"), { control: toB64url(new TextEncoder().encode(JSON.stringify({ kind: "pace", missing: [1], window: 1 }))) });
    expect(put.status).toBe(200);
    const got = await signed(device, "GET", SignalPaths.assist("stream-1"));
    expect(got.status).toBe(200);
    expect(((await got.json()) as { control: string }).control.length).toBeGreaterThan(0);
  });
});

type Signer = { device: TestIdentity["device"]; fingerprint: Uint8Array };

async function signed(
  identity: Signer,
  method: string,
  path: string,
  body?: object,
): Promise<Response> {
  const raw = body ? new TextEncoder().encode(JSON.stringify(body)) : new Uint8Array(0);
  const { signRequest, SIGNATURE_HEADER } = await import("@sealed/core");
  const header = await signRequest(identity.device.signing, identity.fingerprint, method, path, raw);
  return workerFetch(`https://relay.test${path}`, {
    method,
    headers: { [SIGNATURE_HEADER]: header, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? raw : null,
  });
}

async function signedBytes(
  identity: Signer,
  method: string,
  path: string,
  body: Uint8Array,
): Promise<Response> {
  const { signRequest, SIGNATURE_HEADER } = await import("@sealed/core");
  const header = await signRequest(identity.device.signing, identity.fingerprint, method, path, body);
  return workerFetch(`https://relay.test${path}`, {
    method,
    headers: { [SIGNATURE_HEADER]: header, "content-type": "application/octet-stream" },
    body,
  });
}

const ORIGIN = "https://sealed.to";

async function addSecondDevice(id: TestIdentity, label = "iPad") {
  const dev = makeDevice("secure-enclave", label);
  const offer = await createAddDeviceOffer(ORIGIN, { signing: dev.signing, agreementPublicKey: dev.agreement.publicKey, label, protection: dev.protection });
  const code = parseCode(offer.code);
  if (code.kind !== "add-device") throw new Error("unreachable");
  const state = await approveNewDevice(id.client, id.state, id.device.signing, code);
  id.state = state;
  return { device: dev, client: client({ fingerprint: id.fingerprint, signing: dev.signing }), state, fingerprint: id.fingerprint, fp: id.fp };
}

void client;

it("routes opaque vault events only to the recipient, with idempotent retry, cursor and bounded expiry", async () => {
  const owner = await makeIdentity("browser", "Owner");
  const peer = await makeIdentity("browser", "Peer");
  const { seal, open } = await import("@sealed/core/enterprise/crypto");
  const sender = createHybridDevice();
  const receiver = createHybridDevice();
  const bytes = randomBytes(42);
  const event = {
    id: toB64url(randomBytes(16)), expiresAt: Date.now() + 3 * 60_000,
    packet: seal(sender, receiver.public, "test", bytes),
  };
  await owner.client.deliverVaultEvent(peer.fp, event);
  await owner.client.deliverVaultEvent(peer.fp, event);
  await expect(owner.client.deliverVaultEvent(peer.fp, { ...event, expiresAt: event.expiresAt + 1 })).rejects.toMatchObject({ status: 409 });
  await expect(owner.client.deliverVaultEvent(peer.fp, { ...event, expiresAt: 1 })).rejects.toMatchObject({ status: 400 });
  expect((await owner.client.vaultEvents()).events).toEqual([]);
  const { events } = await peer.client.vaultEvents();
  expect(events).toHaveLength(1);
  expect(events[0]!.sender).toBe(owner.fp);
  expect(open(receiver, sender.public, "test", events[0]!.packet)).toEqual(bytes);
  expect((await peer.client.vaultEvents(events[0]!.seq)).events).toEqual([]);
});

describe("remote pairing", () => {
  async function setup() {
    const { signPairingOffer } = await import("@sealed/core");
    const a = await makeIdentity("browser", "Alice");
    const b = await makeIdentity("browser", "Bob");
    const device = createHybridDevice();
    const { record, secret } = createInvitation(device);
    const sender = await signPairingOffer(record, ORIGIN, a.state, a.device.signing, "Alice", device.public.id);
    const offer = (id: TestIdentity) => signPairingOffer(record, ORIGIN, id.state, id.device.signing, id.device.label, createHybridDevice().public.id, sender);
    await a.client.createInvitation(record, sender);
    return { a, b, record, secret, sender, offer };
  }

  it("requires a signed request, a matching secret and two distinct confirmations of one transcript", async () => {
    const { reviewInvitation, signPairingConfirmation } = await import("@sealed/core");
    const { a, b, record, secret, offer } = await setup();
    const id = record.id;
    const recipient = await offer(b);
    const accept = { action: "accept" as const, secret, recipient };
    const anon = await workerFetch("https://relay.test" + SignalPaths.invitation(id), { method: "POST", body: JSON.stringify(accept) });
    expect(anon.status).toBe(401);
    await expect(a.client.actOnInvitation(id, accept)).rejects.toMatchObject({ status: 403 });
    await expect(b.client.actOnInvitation(id, { ...accept, secret: toB64url(randomBytes(16)) })).rejects.toMatchObject({ status: 403 });
    await b.client.actOnInvitation(id, accept);
    await expect(b.client.actOnInvitation(id, accept)).rejects.toMatchObject({ status: 409 });
    const exchange = await a.client.getInvitation(id);
    expect(exchange.record).toEqual(record);
    expect(exchange.state).toBe("accepted");
    const ar = await reviewInvitation(a.client, id, exchange);
    const br = await reviewInvitation(b.client, id, exchange);
    if (ar.phase !== "accepted" || br.phase !== "accepted") throw new Error("not accepted");
    expect(ar.digits).toEqual(br.digits);
    expect(ar.peer.label).toEqual("Bob");
    const confirmA = { action: "confirm" as const, confirmation: await signPairingConfirmation(exchange, "sender", a.device.signing) };
    const confirmB = { action: "confirm" as const, confirmation: await signPairingConfirmation(exchange, "recipient", b.device.signing) };
    await expect(b.client.actOnInvitation(id, confirmA)).rejects.toMatchObject({ status: 403 });
    await b.client.actOnInvitation(id, confirmB);
    await expect(b.client.actOnInvitation(id, confirmB)).rejects.toMatchObject({ status: 409 });
    expect((await a.client.pairingFeed()).items[0]).toMatchObject({ state: "accepted", confirmed: false });
    await a.client.actOnInvitation(id, confirmA);
    const done = await b.client.getInvitation(id);
    expect((await reviewInvitation(b.client, id, done)).phase).toBe("paired");
    await expect(reviewInvitation(a.client, id, { ...done, senderConfirmation: done.recipientConfirmation })).rejects.toThrow(/confirmation/);
    await expect(a.client.actOnInvitation(id, { action: "cancel" })).rejects.toMatchObject({ status: 409 });
  });

  it("serializes competing acceptances, then prevents confirmation after cancellation", async () => {
    const { a, b, record, secret, offer } = await setup();
    const c = await makeIdentity("browser", "Carol");
    const attempts = await Promise.allSettled([b, c].map(async (peer) =>
      peer.client.actOnInvitation(record.id, { action: "accept", secret, recipient: await offer(peer) })));
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = attempts[0]?.status === "fulfilled" ? b : c;
    const loser = winner === b ? c : b;
    await expect(loser.client.getInvitation(record.id)).rejects.toMatchObject({ status: 410 });
    await a.client.actOnInvitation(record.id, { action: "cancel" });
    await expect(winner.client.actOnInvitation(record.id, { action: "confirm", confirmation: toB64url(randomBytes(64)) })).rejects.toMatchObject({ status: 409 });
    expect((await winner.client.getInvitation(record.id)).state).toBe("cancelled");
  });

  it("keeps directory ownership separate and rejects a replay after expiry", async () => {
    const { a, b, record, secret } = await setup();
    const hybrid = createHybridDevice();
    await a.client.registerDirectory("@alice", true, hybrid.public);
    await expect(b.client.registerDirectory("@alice", true, hybrid.public)).rejects.toMatchObject({ status: 409 });
    await env.DB.prepare("UPDATE invitations SET expires_at = 1 WHERE id = ?").bind(record.id).run();
    await expect(b.client.actOnInvitation(record.id, { action: "decline", secret })).rejects.toMatchObject({ status: 410 });
    expect((await a.client.pairingFeed()).items[0]?.state).toBe("expired");
  });

  it("closes declined and replaced links and serializes a simultaneous acceptance and cancellation", async () => {
    const declined = await setup();
    await declined.b.client.actOnInvitation(declined.record.id, { action: "decline", secret: declined.secret });
    expect((await declined.a.client.getInvitation(declined.record.id)).state).toBe("declined");
    await expect(declined.a.client.actOnInvitation(declined.record.id, { action: "replace" })).rejects.toMatchObject({ status: 409 });
    const replaced = await setup();
    await replaced.a.client.actOnInvitation(replaced.record.id, { action: "replace" });
    expect((await replaced.a.client.getInvitation(replaced.record.id)).state).toBe("replaced");
    await expect(replaced.b.client.actOnInvitation(replaced.record.id, { action: "decline", secret: replaced.secret })).rejects.toMatchObject({ status: 409 });
    const { a, b, record, secret, offer } = await setup();
    const recipient = await offer(b);
    const [cancel, accept] = await Promise.allSettled([
      a.client.actOnInvitation(record.id, { action: "cancel" }),
      b.client.actOnInvitation(record.id, { action: "accept", secret, recipient }),
    ]);
    // Cancellation may precede the accept, or close an accepted comparison.
    expect(cancel.status).toBe("fulfilled");
    if (accept.status === "rejected") expect(accept.reason).toMatchObject({ status: 409 });
    expect((await a.client.getInvitation(record.id)).state).toBe("cancelled");
  });
});

describe("Signal one-time file release", () => {
  it("checks upload and claim authority, commits wrap with approval and invalidates it on revocation", async () => {
    const { startShare, claimTransfer, downloadTransfer, waitForApproval } = await import("@sealed/core");
    const { file, bytesOf, MemorySink } = await import("./helpers");
    const sender = await makeIdentity("secure-enclave", "Test phone");
    const stranger = await makeIdentity("secure-enclave", "Independent phone");
    const receiver = makeDevice("browser");
    const hybridRecipient = createHybridDevice();
    const payload = bytesOf(14300);
    let authorized = true;
    const share = await startShare({
      client: sender.client, origin: "https://sealed.test", files: [file("notes.bin", payload)], mode: "direct",
      sender: { keys: sender.device, label: sender.device.label, fingerprint: sender.fingerprint },
      hybridSender: createHybridDevice(),
      checkRelease: async () => { if (!authorized) throw new Error("access expired"); },
    });
    await share.uploaded;
    const id = share.transferId;
    await expect(client().publishSenderHybrid(id, "unrelated", hybridRecipient.public)).rejects.toMatchObject({ status: 401 });
    const handle = await claimTransfer({ client: client(), transferId: share.transferIdBytes, claimSecret: share.claimSecret,
      device: receiver, label: receiver.label, hybridDevice: hybridRecipient.public });
    const cid = handle.claimId;
    const invalid = id + "." + toB64url(randomBytes(32));
    await expect(client().bindClaimHybrid(id, cid, invalid, hybridRecipient.public)).rejects.toMatchObject({ status: 401 });
    await expect(client().bindClaimHybrid(id, cid, handle.claimToken, createHybridDevice().public)).rejects.toMatchObject({ status: 409 });
    await expect(stranger.client.claimHybridDevice(id, cid)).rejects.toMatchObject({ status: 403 });
    const claim = (await sender.client.transferStatus(id)).claims[0]!;
    expect(handle.sas).toBe(share.sasFor(claim));
    await expect(share.approve(claim, async () => { authorized = false; return { kind: "device" }; })).rejects.toThrow("access expired");
    await expect(client().fetchHybridClaimWrap(id, cid, handle.claimToken)).rejects.toMatchObject({ status: 403 });
    authorized = true;
    await share.approve(claim, async () => ({ kind: "device" }));
    expect(await waitForApproval(client(), handle)).toBe("approved");
    await expect(client().fetchHybridClaimWrap(id, cid, invalid)).rejects.toMatchObject({ status: 401 });
    const sink = new MemorySink();
    await downloadTransfer({ client: client(), transferId: id, auth: {claimId: cid, claimToken: handle.claimToken},
      device: receiver, hybridRecipient, sink, requireSigner: sender.device.signing.publicKey });
    expect(sink.bytes("notes.bin")).toEqual(payload);
    await share.revoke(cid);
    await expect(client().fetchHybridClaimWrap(id, cid, handle.claimToken)).rejects.toMatchObject({ status: 410 });
  });
});

it("rejects a substituted hybrid device pin and retains compatibility with legacy in-person QR codes", async () => {
  const { createBoundPairingOffer, createPairingOffer, verifyScannedPairingCode } = await import("@sealed/core");
  const a = await makeIdentity("browser", "Alice");
  const b = await makeIdentity("browser", "Bob");
  const hybrid = createHybridDevice();
  const modern = await createBoundPairingOffer(ORIGIN, a.state, "Alice", hybrid.public.id, a.device.signing);
  const code = parseCode(modern.code);
  const legacy = parseCode(createPairingOffer(ORIGIN, a.state, "Alice").code);
  if (code.kind !== "pair" || legacy.kind !== "pair") throw new Error("Expected pairing codes");
  expect((await verifyScannedPairingCode(b.client, code)).hybridDeviceId).toBe(hybrid.public.id);
  await expect(verifyScannedPairingCode(b.client, { ...code, hybridDeviceId: createHybridDevice().public.id })).rejects.toThrow(/hybrid device/);
  expect((await verifyScannedPairingCode(b.client, legacy)).hybridDeviceId).toBeUndefined();
});

it("delivers authenticated hybrid files through Inbox once, without reclaiming a consumed prekey", async () => {
  const { generateHybridPrekey, sendToContact, receiveHybridPaired } = await import("@sealed/core");
  const { file, bytesOf, MemorySink } = await import("./helpers");
  const a = await makeIdentity("browser", "Laptop");
  const b = await makeIdentity("browser", "Phone");
  const sender = createHybridDevice();
  const recipient = createHybridDevice();
  const prekey = generateHybridPrekey(recipient);
  await a.client.publishHybridDevice(a.fp, sender.public);
  await b.client.publishHybridDevice(b.fp, recipient.public);
  const publish = () => b.client.uploadHybridPrekeys(b.fp, recipient.public.id, [prekey.public]);
  await publish();
  const data = bytesOf(1213, 39);
  const sent = await sendToContact({
    client: a.client, recipient: b.state, self: a.state,
    files: [file("one.bin", data)],
    sender: { keys: a.device, label: a.device.label, fingerprint: a.fingerprint },
    hybrid: { sender, recipientPin: recipient.public.id },
  });
  expect(sent.recipients).toBe(1);
  const { items } = await b.client.hybridMailbox() as {items: import("@sealed/core").HybridMailboxItem[]};
  expect(items).toHaveLength(1);
  const item = items[0]!;
  expect(item.transfer_id).toBe(sent.transferId);
  expect(item.prekey_id).toBe(prekey.public.id);
  await publish();
  await expect(a.client.claimHybridPrekeys(b.fp)).rejects.toMatchObject({ status: 404 });
  const sink = new MemorySink();
  const args = { client: b.client, item, recipient, sender: sender.public, prekeyOpener: prekey.secret.device,
    device: b.device, sink, requireSigner: a.device.signing.publicKey };
  await expect(receiveHybridPaired({ ...args, item: {...item, transfer_id: toB64url(randomBytes(16))} })).rejects.toThrow();
  const staged = new MemorySink();
  await expect(receiveHybridPaired({
    ...args, sink: staged, onHandled: async () => { throw new Error("replay storage full"); },
  })).rejects.toThrow("replay storage full");
  expect(staged.bytes("one.bin")).toEqual(data);
  await expect(b.client.hybridMailbox()).resolves.toMatchObject({ items: [{ transfer_id: item.transfer_id }] });
  const handled: string[] = [];
  await receiveHybridPaired({ ...args, onHandled: id => { handled.push(id); } });
  expect(handled).toEqual([item.transfer_id]);
  expect(sink.bytes("one.bin")).toEqual(data);
  await expect(b.client.hybridMailbox()).resolves.toMatchObject({ items: [] });
  await expect(receiveHybridPaired({ ...args, handled: [item.transfer_id] })).rejects.toThrow();
});

describe("Hybrid delivery to identity-chain devices", () => {
  it("requires the authenticated signer, rejects substitution and keeps a signed binding through legacy PUTs", async () => {
    const { signHybridAssociation, verifyHybridAssociation } = await import("@sealed/core");
    const id = await makeIdentity("browser", "Computer");
    const sibling = await addSecondDevice(id);
    const device = createHybridDevice();
    const other = createHybridDevice();
    const path = SignalPaths.identityDevice(id.fp);
    const proof = await signHybridAssociation(id.fp, id.device.signing, device.public);
    expect((await signed(sibling, "PUT", path, proof)).status).toBe(403);
    expect((await signed(id, "PUT", path, { ...proof, hybrid_device: other.public })).status).toBe(400);
    expect((await signed(id, "PUT", path, { ...proof, signature: null })).status).toBe(400);
    expect((await signed(id, "PUT", path, { hybrid_device: device.public })).status).toBe(200);
    expect(await id.client.lookupHybridDevices(id.fp)).toEqual({ devices: [] });
    await id.client.publishHybridDevice(id.fp, device.public);
    expect((await signed(id, "PUT", path, { hybrid_device: device.public })).status).toBe(200);
    await expect(id.client.publishHybridDevice(id.fp, other.public)).rejects.toMatchObject({ status: 409 });
    await expect(sibling.client.publishHybridDevice(id.fp, device.public)).rejects.toMatchObject({ status: 409 });
    await sibling.client.publishHybridDevice(id.fp, other.public);
    const { devices } = await id.client.lookupHybridDevices(id.fp);
    expect(devices.map(d => d.hybrid_device.id)).toEqual([device.public.id, other.public.id]);
    for (const d of devices) verifyHybridAssociation(d);
    expect(await id.client.lookupHybridDevice(id.fp)).toEqual({ hybrid_device: device.public });
  });

  it("delivers distinct wraps to both contact devices and the sender's other device, with independent ACK and retry", async () => {
    const { generateHybridPrekey, sendToContact, receiveHybridPaired } = await import("@sealed/core");
    const { file, bytesOf, MemorySink } = await import("./helpers");
    const sender = await makeIdentity("browser", "Desktop");
    const sibling = await addSecondDevice(sender, "My phone");
    const contact = await makeIdentity("browser", "Laptop");
    const tablet = await addSecondDevice(contact);
    const from = createHybridDevice(), own = createHybridDevice(), first = createHybridDevice(), second = createHybridDevice();
    for (const [id, device] of [[sender, from], [sibling, own], [contact, first], [tablet, second]] as const) {
      await id.client.publishHybridDevice(id.fp, device.public);
    }
    const prekey = generateHybridPrekey(second);
    await expect(contact.client.uploadHybridPrekeys(contact.fp, second.public.id, [prekey.public])).rejects.toMatchObject({ status: 403 });
    await expect(tablet.client.uploadHybridPrekeys(contact.fp, second.public.id, [{ ...prekey.public, id: toB64url(randomBytes(8)) }])).rejects.toMatchObject({ status: 400 });
    await tablet.client.uploadHybridPrekeys(contact.fp, second.public.id, [prekey.public]);
    await expect(sender.client.claimHybridPrekeys(contact.fp, first.public.id)).rejects.toMatchObject({ status: 404 });

    const data = bytesOf(820, 41);
    const sent = await sendToContact({
      client: sender.client, self: sender.state, recipient: contact.state,
      files: [file("archive.bin", data)],
      sender: { keys: sender.device, label: sender.device.label, fingerprint: sender.fingerprint },
      hybrid: { sender: from, recipientPin: second.public.id },
    });
    expect(sent.recipients).toBe(3);
    sent.cek.fill(0);
    await expect(sender.client.hybridMailbox()).resolves.toEqual({ items: [] });
    await sender.client.ackHybridMailbox(sent.transferId);
    const recipients = [[contact, first], [tablet, second], [sibling, own]] as const;
    for (const [identity, key] of recipients) {
      const { items } = await identity.client.hybridMailbox() as { items: import("@sealed/core").HybridMailboxItem[] };
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item).toMatchObject({ transfer_id: sent.transferId, sender_device: toB64url(sender.device.signing.publicKey),
        sender_fp: sender.fp, device: key.public.id, prekey_id: identity === tablet ? prekey.public.id : null });
      const sink = new MemorySink();
      const args = { client: identity.client, item, recipient: key, sender: from.public,
        prekeyOpener: identity === tablet ? prekey.secret.device : undefined, device: identity.device, sink };
      await expect(receiveHybridPaired({ ...args, requireSigner: sibling.device.signing.publicKey })).rejects.toThrow(/signer/);
      await receiveHybridPaired({ ...args, requireSigner: sender.device.signing.publicKey });
      expect(sink.bytes("archive.bin")).toEqual(data);
      const retry = [{ device: item.device, wrap: item.wrap, prekey_id: item.prekey_id }];
      await expect(sibling.client.deliverHybrid(identity.fp, sent.transferId, retry)).rejects.toMatchObject({ status: 403 });
      await sender.client.deliverHybrid(identity.fp, sent.transferId, retry);
      await expect(identity.client.hybridMailbox()).resolves.toEqual({ items: [] });
    }
  });

  it("rejects a mixed batch atomically, restricts download grants and removes revoked destinations", async () => {
    const sender = await makeIdentity();
    const recipient = await makeIdentity();
    const second = await addSecondDevice(recipient);
    const from = createHybridDevice(), one = createHybridDevice(), two = createHybridDevice();
    await sender.client.publishHybridDevice(sender.fp, from.public);
    await recipient.client.publishHybridDevice(recipient.fp, one.public);
    await second.client.publishHybridDevice(recipient.fp, two.public);
    const { transfer_id: id } = await sender.client.createTransfer({ mode: "paired", size_bucket: 65536, segments: 1, ttl_seconds: 3600 });
    const address = (device: typeof one) => ({
      device: device.public.id, prekey_id: null,
      wrap: toB64url(encodeHybridWrap(wrapHybridCek(from, device.public, randomBytes(32), {
        mode: "paired", transferId: id, expires: Date.now() + 60_000,
      }))),
    });
    const a = address(one), b = address(two);
    await expect(sender.client.deliverHybrid(recipient.fp, id, [a, { ...b, device: one.public.id }])).rejects.toMatchObject({ status: 400 });
    await expect(recipient.client.hybridMailbox()).resolves.toEqual({ items: [] });
    await expect(recipient.client.downloadManifest(id, "device")).rejects.toMatchObject({ status: 403 });
    await sender.client.deliverHybrid(recipient.fp, id, [b]);
    await expect(recipient.client.downloadManifest(id, "device")).rejects.toMatchObject({ status: 403 });
    await recipient.client.ackHybridMailbox(id);
    await expect(second.client.hybridMailbox()).resolves.toMatchObject({ items: [{ transfer_id: id }] });
    await recipient.client.appendLinks([await makeLink(recipient.state, recipient.device.signing, {
      type: "revoke_device", signingPublicKey: second.device.signing.publicKey, reason: "lost",
    })]);
    await expect(second.client.hybridMailbox()).rejects.toMatchObject({ status: 401 });
    await expect(second.client.ackHybridMailbox(id)).rejects.toMatchObject({ status: 401 });
    await expect(second.client.downloadManifest(id, "device")).rejects.toMatchObject({ status: 401 });
    await expect(sender.client.claimHybridPrekeys(recipient.fp, two.public.id)).rejects.toMatchObject({ status: 409 });
    await expect(sender.client.deliverHybrid(recipient.fp, id, [b])).rejects.toMatchObject({ status: 409 });
    const { devices } = await sender.client.lookupHybridDevices(recipient.fp);
    expect(devices.map(d => d.hybrid_device.id)).toEqual([one.public.id]);
  });

  it("keeps pre-association singleton mail and legacy prekey addressing readable only by the owner", async () => {
    const { generateHybridPrekey } = await import("@sealed/core");
    const sender = await makeIdentity();
    const receiver = await makeIdentity();
    const from = createHybridDevice(), device = createHybridDevice(), other = createHybridDevice();
    const key = generateHybridPrekey(device);
    const id = toB64url(randomBytes(16));
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO hybrid_devices VALUES (?, ?, ?)").bind(receiver.fp, JSON.stringify(device.public), now).run();
    await env.DB.prepare("INSERT INTO hybrid_prekeys (fp, device, prekey_id, bundle, expires_at, claimed) VALUES (?, ?, ?, ?, ?, 1)")
      .bind(receiver.fp, device.public.id, key.public.id, JSON.stringify(key.public), now + 60).run();
    await env.DB.prepare("INSERT INTO hybrid_mailbox (transfer_id, recipient_fp, device, sender_fp, prekey_id, wrap, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, receiver.fp, key.public.deviceId, sender.fp, key.public.id, "bGVnYWN5IGJ5dGVz", now, now + 60).run();
    await expect(receiver.client.lookupHybridDevice(receiver.fp)).resolves.toEqual({ hybrid_device: device.public });
    await expect(receiver.client.lookupHybridDevices(receiver.fp)).resolves.toEqual({ devices: [] });
    await expect(receiver.client.hybridMailbox()).resolves.toMatchObject({ items: [{ transfer_id: id, wrap: "bGVnYWN5IGJ5dGVz" }] });
    await receiver.client.publishHybridDevice(receiver.fp, device.public);
    const second = await addSecondDevice(receiver);
    await second.client.publishHybridDevice(receiver.fp, other.public);
    await second.client.ackHybridMailbox(id);
    await expect(second.client.hybridMailbox()).resolves.toEqual({ items: [] });
    await expect(receiver.client.hybridMailbox()).resolves.toMatchObject({ items: [{ transfer_id: id, wrap: "bGVnYWN5IGJ5dGVz" }] });
    await receiver.client.ackHybridMailbox(id);
    await expect(receiver.client.hybridMailbox()).resolves.toEqual({ items: [] });

    const fresh = generateHybridPrekey(device);
    await receiver.client.uploadHybridPrekeys(receiver.fp, device.public.id, [fresh.public]);
    const claim = await sender.client.claimHybridPrekeys(receiver.fp) as { device: string };
    expect(claim.device).toBe(device.public.id);
    await sender.client.publishHybridDevice(sender.fp, from.public);
    const transfer = await sender.client.createTransfer({ mode: "paired", size_bucket: 65536, segments: 1, ttl_seconds: 3600 });
    const wrap = wrapHybridCek(from, fresh.secret.device.public, randomBytes(32), {
      mode: "paired", transferId: transfer.transfer_id, expires: Date.now() + 60_000, prekeyId: fresh.public.id,
    });
    await sender.client.deliverHybrid(receiver.fp, transfer.transfer_id, [{
      device: fresh.public.deviceId, prekey_id: fresh.public.id, wrap: toB64url(encodeHybridWrap(wrap)),
    }]);
    await expect(receiver.client.hybridMailbox()).resolves.toMatchObject({ items: [{ device: device.public.id, prekey_id: fresh.public.id }] });
    await expect(second.client.hybridMailbox()).resolves.toEqual({ items: [] });
  });
});
