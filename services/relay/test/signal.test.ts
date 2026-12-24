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
