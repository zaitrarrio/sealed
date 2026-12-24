/**
 * Signal v2 routes: directory lookup, durable invitations, hybrid wraps and mixed-site shards.
 * The relay still never holds a content key.
 */
import {
  ASSISTED_CONTROL_MAX_BYTES,
  CreateInvitationRequest,
  CreatePlacementRequest,
  HybridDeliverRequest,
  InvitationActionRequest,
  RegisterDirectoryRequest,
  SignalLimits,
  SignalPaths,
  defaultDestinations,
  packPlacedObjects,
  encodePlacement,
  fromB64url,
  invitationSecretMatches,
  normalizeAddress,
  recoverPlacement,
  sha256,
  toB64url,
  verifyInvitation,
  type InvitationRecord,
  type PlacementManifest,
  HARDWARE_PROTECTIONS,
  approvalAction,
  repairPlacement,
  utf8,
  HYBRID_WRAP_MARKER,
  PLACEMENT_QUOTA_BYTES,
  missingShards,
  recoverPlacement as recoverPlacementCore,
} from "@sealed/core";
import type { Hono } from "hono";
import { deviceAuth, hasDeviceSignature, jsonBody, rawBody, requireBearer, transferIdFromClaimToken, type AppContext, type AppEnv } from "./auth";
import type { Env } from "./env";
import { Errors, HttpError, unwrap } from "./http";
import { FINGERPRINT_BYTES, TRANSFER_ID_BYTES, isB64Id, nowSeconds } from "./util";
import { relyingParty, verifyAssertion } from "./webauthn";
import type { UvEvidence } from "@sealed/core";

const OK = { ok: true } as const;

function jsonParse<T>(schema: { parse: (v: unknown) => T }, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (e) {
    throw Errors.badRequest(e instanceof Error ? e.message : "invalid body");
  }
}

async function putShard(bucket: R2Bucket, key: string, bytes: Uint8Array, expiresAt: number): Promise<void> {
  const obj = await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { expires: String(expiresAt) },
  });
  if (!obj) throw new Error("R2 put returned no object");
}

export function shardKey(transferId: string, slot: number): string {
  return `s/${transferId}/${slot}`;
}

function siteBucket(env: Env, domain: string, kind: PlacementManifest["slots"][number]["kind"] = "site"): R2Bucket {
  if (kind === "device") {
    if (!env.BUCKET_D) throw Errors.forbidden("consenting device shard storage is not configured");
    return env.BUCKET_D;
  }
  if (domain === "site-b") {
    if (!env.BUCKET_B) throw Errors.forbidden("independent site-b storage is not configured");
    return env.BUCKET_B;
  }
  return env.BUCKET;
}

function transferStub(env: Env, id: string) {
  return env.TRANSFER.getByName(id);
}

function identityStub(env: Env, fp: string) {
  return env.IDENTITY.getByName(fp);
}

async function placementReadAuth(c: AppContext, id: string): Promise<void> {
  if (hasDeviceSignature(c)) {
    await deviceAuth(c);
    return;
  }
  const token = requireBearer(c);
  if (transferIdFromClaimToken(token) !== id) throw Errors.unauthorized("claim token is for a different transfer");
}

export function mountSignal(app: Hono<AppEnv>): void {
  app.put(SignalPaths.myDirectory(), async (c) => {
    const auth = await deviceAuth(c);
    const body = jsonParse(RegisterDirectoryRequest, await jsonBody(c));
    const address = normalizeAddress(body.address);
    await c.env.DB.prepare(
      "INSERT INTO directory (address, fp, discoverable, hybrid_device, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET fp = excluded.fp, discoverable = excluded.discoverable, hybrid_device = excluded.hybrid_device, updated_at = excluded.updated_at",
    )
      .bind(address, auth.fp, body.discoverable ? 1 : 0, JSON.stringify(body.hybrid_device), nowSeconds())
      .run();
    return c.json({ address, discoverable: body.discoverable });
  });

  app.get("/v2/directory/:address", async (c) => {
    await deviceAuth(c);
    const raw = decodeURIComponent(c.req.param("address") ?? "");
    const address = normalizeAddress(raw.startsWith("@") ? raw : `@${raw}`);
    const row = await c.env.DB.prepare("SELECT address, fp, hybrid_device, discoverable FROM directory WHERE address = ?")
      .bind(address)
      .first<{ address: string; fp: string; hybrid_device: string; discoverable: number }>();
    if (!row || !row.discoverable) throw Errors.notFound("unknown address");
    c.header("cache-control", "no-store");
    return c.json({ address: row.address, fingerprint: row.fp, hybrid_device: JSON.parse(row.hybrid_device) });
  });

  app.post(SignalPaths.invitations(), async (c) => {
    const auth = await deviceAuth(c);
    const body = jsonParse(CreateInvitationRequest, await jsonBody(c));
    const record = body.record as InvitationRecord;
    if (!record || record.from === undefined) throw Errors.badRequest("invitation record required");
    try {
      verifyInvitation(record, record.fromDevice);
    } catch (e) {
      throw Errors.badRequest(e instanceof Error ? e.message : "invitation signature");
    }
    const now = Date.now();
    if (record.expiresAt <= now) throw Errors.badRequest("invitation already expired");
    let toFp: string | null = null;
    if (record.toAddress) {
      const dest = await c.env.DB.prepare("SELECT fp, discoverable FROM directory WHERE address = ?")
        .bind(record.toAddress)
        .first<{ fp: string; discoverable: number }>();
      if (dest?.discoverable) toFp = dest.fp;
    }
    await c.env.DB.prepare(
      "INSERT INTO invitations (id, from_fp, to_address, to_fp, secret_hash, record, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    )
      .bind(record.id, auth.fp, record.toAddress, toFp, record.linkSecretHash, JSON.stringify(record), Math.floor(record.createdAt / 1000), Math.floor(record.expiresAt / 1000))
      .run();
    return c.json({ id: record.id, expires_at: record.expiresAt }, 201);
  });

  app.get(SignalPaths.invitationInbox(), async (c) => {
    const auth = await deviceAuth(c);
    const now = nowSeconds();
    const rows = await c.env.DB.prepare(
      "SELECT record FROM invitations WHERE (to_fp = ? OR from_fp = ?) AND state = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 50",
    )
      .bind(auth.fp, auth.fp, now)
      .all<{ record: string }>();
    c.header("cache-control", "no-store");
    return c.json({ invitations: rows.results.map((r) => JSON.parse(r.record)) });
  });

  app.get(SignalPaths.invitation(":id"), async (c) => {
    const id = c.req.param("id") ?? "";
    const row = await c.env.DB.prepare("SELECT record, expires_at, state FROM invitations WHERE id = ?")
      .bind(id)
      .first<{ record: string; expires_at: number; state: string }>();
    if (!row) throw Errors.notFound();
    if (row.expires_at <= nowSeconds() && row.state === "pending") {
      await c.env.DB.prepare("UPDATE invitations SET state = 'expired' WHERE id = ?").bind(id).run();
      throw new HttpError(410, "expired", "invitation expired");
    }
    c.header("cache-control", "no-store");
    return c.json({ record: JSON.parse(row.record), state: row.state });
  });

  app.post(SignalPaths.invitation(":id"), async (c) => {
    const id = c.req.param("id") ?? "";
    const body = jsonParse(InvitationActionRequest, await jsonBody(c));
    const row = await c.env.DB.prepare("SELECT record, secret_hash, state, from_fp, to_fp, expires_at FROM invitations WHERE id = ?")
      .bind(id)
      .first<{ record: string; secret_hash: string; state: string; from_fp: string; to_fp: string | null; expires_at: number }>();
    if (!row) throw Errors.notFound();
    if (row.expires_at <= nowSeconds()) throw new HttpError(410, "expired", "invitation expired");
    const record = JSON.parse(row.record) as InvitationRecord;
    if (body.action === "cancel") {
      const auth = await deviceAuth(c);
      if (auth.fp !== row.from_fp) throw Errors.forbidden();
      record.state = "cancelled";
    } else {
      if (!body.secret || !invitationSecretMatches(record, body.secret)) throw Errors.forbidden("invitation secret mismatch");
      record.state = body.action === "accept" ? "accepted" : "declined";
    }
    await c.env.DB.prepare("UPDATE invitations SET state = ?, record = ? WHERE id = ?").bind(record.state, JSON.stringify(record), id).run();
    return c.json({ record });
  });

  app.post(SignalPaths.hybridPrekeys(":fp"), async (c) => {
    const fp = c.req.param("fp") ?? "";
    const auth = await deviceAuth(c);
    if (auth.fp !== fp) throw Errors.forbidden();
    const body = (await jsonBody(c)) as { device?: string; prekeys?: unknown[] };
    if (!body.device || !Array.isArray(body.prekeys) || body.prekeys.length > 20) throw Errors.badRequest("prekeys required");
    for (const prekey of body.prekeys) {
      const encoded = JSON.stringify(prekey);
      if (encoded.length > SignalLimits.maxHybridPrekeyBytes) throw Errors.badRequest("hybrid prekey too large");
      const id = (prekey as { id?: string }).id;
      const expires = (prekey as { expires?: number }).expires;
      if (!id || !expires) throw Errors.badRequest("malformed hybrid prekey");
      await c.env.DB.prepare(
        "INSERT OR REPLACE INTO hybrid_prekeys (fp, device, prekey_id, bundle, expires_at, claimed) VALUES (?, ?, ?, ?, ?, 0)",
      )
        .bind(fp, body.device, id, encoded, Math.floor(expires / 1000))
        .run();
    }
    return c.json({ uploaded: body.prekeys.length });
  });

  app.post(SignalPaths.hybridClaimPrekeys(":fp"), async (c) => {
    await deviceAuth(c);
    const fp = c.req.param("fp") ?? "";
    const row = await c.env.DB.prepare(
      "SELECT device, prekey_id, bundle FROM hybrid_prekeys WHERE fp = ? AND claimed = 0 AND expires_at > ? LIMIT 1",
    )
      .bind(fp, nowSeconds())
      .first<{ device: string; prekey_id: string; bundle: string }>();
    if (!row) throw Errors.notFound("no hybrid prekeys");
    await c.env.DB.prepare("UPDATE hybrid_prekeys SET claimed = 1 WHERE fp = ? AND device = ? AND prekey_id = ?")
      .bind(fp, row.device, row.prekey_id)
      .run();
    return c.json({ device: row.device, prekey: JSON.parse(row.bundle) });
  });

  app.post(SignalPaths.hybridMailbox(":fp"), async (c) => {
    const fp = c.req.param("fp") ?? "";
    if (!isB64Id(fp, FINGERPRINT_BYTES)) throw Errors.notFound();
    const auth = await deviceAuth(c);
    const body = jsonParse(HybridDeliverRequest, await jsonBody(c));
    if (!isB64Id(body.transfer_id, TRANSFER_ID_BYTES)) throw Errors.badRequest("transfer_id must be 16 bytes");
    const t = transferStub(c.env, body.transfer_id);
    const { expiresAt } = unwrap(await t.grant(auth.fp, fp, []));
    const now = nowSeconds();
    const mailboxExpires = Math.min(expiresAt, now + 30 * 86400);
    for (const wrap of body.wraps) {
      let bytes: Uint8Array;
      try {
        bytes = fromB64url(wrap.wrap);
      } catch {
        throw Errors.badRequest("wrap must be base64url");
      }
      if (bytes.length <= 1024) throw Errors.badRequest("classical wraps cannot carry a hybrid transfer");
      if (bytes.length > SignalLimits.maxHybridWrapBytes) throw Errors.tooLarge("hybrid wrap too large");
      await c.env.DB.prepare(
        "INSERT OR REPLACE INTO hybrid_mailbox (transfer_id, recipient_fp, device, sender_fp, prekey_id, wrap, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(body.transfer_id, fp, wrap.device, auth.fp, wrap.prekey_id, wrap.wrap, now, mailboxExpires)
        .run();
    }
    const devices = await identityStub(c.env, fp).activeDeviceIds();
    if (!devices) throw Errors.notFound("unknown recipient identity");
    unwrap(await t.grant(auth.fp, fp, devices));
    await identityStub(c.env, fp).nudgeMailbox(body.transfer_id);
    return c.json(OK);
  });

  app.get(SignalPaths.myHybridMailbox(), async (c) => {
    const auth = await deviceAuth(c);
    const rows = await c.env.DB.prepare(
      "SELECT transfer_id, device, sender_fp, prekey_id, wrap, expires_at FROM hybrid_mailbox WHERE recipient_fp = ? AND expires_at > ?",
    )
      .bind(auth.fp, nowSeconds())
      .all<{ transfer_id: string; device: string; sender_fp: string; prekey_id: string | null; wrap: string; expires_at: number }>();
    c.header("cache-control", "no-store");
    return c.json({ items: rows.results });
  });

  app.delete(SignalPaths.myHybridMailboxItem(":transferId"), async (c) => {
    const transferId = c.req.param("transferId") ?? "";
    if (!isB64Id(transferId, TRANSFER_ID_BYTES)) throw Errors.notFound();
    const auth = await deviceAuth(c);
    await c.env.DB.prepare("DELETE FROM hybrid_mailbox WHERE recipient_fp = ? AND transfer_id = ?").bind(auth.fp, transferId).run();
    return c.json(OK);
  });

  app.post(SignalPaths.placements(), async (c) => {
    const auth = await deviceAuth(c);
    const body = jsonParse(CreatePlacementRequest, await jsonBody(c));
    const manifest = body.manifest as PlacementManifest;
    if (!manifest || manifest.k !== body.k || manifest.n !== body.n) throw Errors.badRequest("placement manifest mismatch");
    if (!c.env.BUCKET_B || !c.env.BUCKET_D) throw Errors.forbidden("independent site storage is not configured");
    const used = await c.env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM shards s JOIN placements p ON p.transfer_id = s.transfer_id WHERE p.owner_fp = ?")
      .bind(auth.fp)
      .first<{ n: number }>();
    if ((used?.n ?? 0) > PLACEMENT_QUOTA_BYTES) throw Errors.forbidden("quota");
    const physical = body.access_expires + 31 * 86400;
    await c.env.DB.prepare(
      "INSERT INTO placements (transfer_id, owner_fp, manifest, k, n, hold, access_expires, physical_expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(body.transfer_id, auth.fp, JSON.stringify(manifest), body.k, body.n, body.hold ? 1 : 0, body.access_expires, physical, nowSeconds())
      .run();
    for (const slot of manifest.slots) {
      await c.env.DB.prepare("INSERT INTO shards (transfer_id, slot, domain, kind, digest, bytes) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(body.transfer_id, slot.index, slot.domain, slot.kind, slot.digest, slot.bytes)
        .run();
    }
    return c.json({ transfer_id: body.transfer_id, physical_expires: physical }, 201);
  });

  app.put(SignalPaths.shard(":id", ":slot" as unknown as number), async (c) => {
    const auth = await deviceAuth(c, { maxBody: SignalLimits.maxShardBytes + 1024 });
    const id = c.req.param("id") ?? "";
    const slot = Number(c.req.param("slot"));
    const placement = await c.env.DB.prepare("SELECT owner_fp, physical_expires, hold, manifest FROM placements WHERE transfer_id = ?")
      .bind(id)
      .first<{ owner_fp: string; physical_expires: number; hold: number; manifest: string }>();
    if (!placement) throw Errors.notFound();
    if (placement.owner_fp !== auth.fp) throw Errors.forbidden();
    const bytes = await rawBody(c, SignalLimits.maxShardBytes);
    const manifest = JSON.parse(placement.manifest) as PlacementManifest;
    const meta = manifest.slots.find((s) => s.index === slot);
    if (!meta) throw Errors.badRequest("unknown slot");
    if (toB64url(sha256(bytes)) !== meta.digest) throw Errors.badRequest("shard digest mismatch");
    const bucket = siteBucket(c.env, meta.domain, meta.kind);
    await putShard(bucket, shardKey(id, slot), bytes, placement.physical_expires);
    await c.env.DB.prepare("UPDATE shards SET stored_at = ?, bytes = ? WHERE transfer_id = ? AND slot = ?")
      .bind(nowSeconds(), bytes.length, id, slot)
      .run();
    return c.json(OK);
  });

  app.get(SignalPaths.shard(":id", ":slot" as unknown as number), async (c) => {
    await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const slot = Number(c.req.param("slot"));
    const placement = await c.env.DB.prepare("SELECT access_expires, hold, manifest FROM placements WHERE transfer_id = ?")
      .bind(id)
      .first<{ access_expires: number; hold: number; manifest: string }>();
    if (!placement) throw Errors.notFound();
    if (!placement.hold && placement.access_expires <= nowSeconds()) throw new HttpError(410, "expired", "placement access expired");
    const manifest = JSON.parse(placement.manifest) as PlacementManifest;
    const meta = manifest.slots.find((s) => s.index === slot);
    if (!meta) throw Errors.notFound();
    const bucket = siteBucket(c.env, meta.domain, meta.kind);
    const obj = await bucket.get(shardKey(id, slot));
    if (!obj) throw Errors.notFound("shard offline");
    return new Response(obj.body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
  });

  app.post(SignalPaths.shardAck(":id", ":slot" as unknown as number), async (c) => {
    const auth = await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const slot = Number(c.req.param("slot"));
    const ack = await jsonBody(c);
    await c.env.DB.prepare("UPDATE shards SET ack = ?, stored_at = ? WHERE transfer_id = ? AND slot = ?")
      .bind(JSON.stringify(ack), nowSeconds(), id, slot)
      .run();
    void auth;
    return c.json(OK);
  });

  app.post(`${SignalPaths.placement(":id")}/recover`, async (c) => {
    const id = c.req.param("id") ?? "";
    await placementReadAuth(c, id);
    const placement = await c.env.DB.prepare("SELECT manifest, hold, access_expires FROM placements WHERE transfer_id = ?").bind(id).first<{ manifest: string; hold: number; access_expires: number }>();
    if (!placement) throw Errors.notFound();
    if (!placement.hold && placement.access_expires <= nowSeconds()) throw new HttpError(410, "expired", "placement access expired");
    const manifest = JSON.parse(placement.manifest) as PlacementManifest;
    const recovered = [];
    for (const slot of manifest.slots) {
      const bucket = siteBucket(c.env, slot.domain, slot.kind);
      const obj = await bucket.get(shardKey(id, slot.index));
      if (!obj) continue;
      recovered.push({ index: slot.index, bytes: new Uint8Array(await obj.arrayBuffer()) });
    }
    try {
      const bytes = recoverPlacement(manifest, recovered);
      return new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
    } catch (e) {
      throw Errors.conflict(e instanceof Error ? e.message : "insufficient-shards");
    }
  });

  app.put(SignalPaths.identityDevice(":fp"), async (c) => {
    const fp = c.req.param("fp") ?? "";
    const auth = await deviceAuth(c);
    if (auth.fp !== fp) throw Errors.forbidden();
    const body = (await jsonBody(c)) as { hybrid_device?: unknown };
    if (!body.hybrid_device) throw Errors.badRequest("hybrid device required");
    await c.env.DB.prepare(
      "INSERT INTO hybrid_devices (fp, hybrid_device, updated_at) VALUES (?, ?, ?) ON CONFLICT(fp) DO UPDATE SET hybrid_device = excluded.hybrid_device, updated_at = excluded.updated_at",
    )
      .bind(fp, JSON.stringify(body.hybrid_device), nowSeconds())
      .run();
    return c.json(OK);
  });

  app.get(SignalPaths.identityDevice(":fp"), async (c) => {
    await deviceAuth(c);
    const fp = c.req.param("fp") ?? "";
    const row = await c.env.DB.prepare("SELECT hybrid_device FROM hybrid_devices WHERE fp = ?").bind(fp).first<{ hybrid_device: string }>();
    if (!row) throw Errors.notFound("incompatible-recipient");
    return c.json({ hybrid_device: JSON.parse(row.hybrid_device) });
  });

  app.put(SignalPaths.senderHybrid(":id"), async (c) => {
    const id = c.req.param("id") ?? "";
    const token = requireBearer(c);
    void token;
    const body = (await jsonBody(c)) as { hybrid_device?: unknown };
    if (!body.hybrid_device) throw Errors.badRequest("hybrid device required");
    await c.env.DB.prepare("INSERT OR REPLACE INTO transfer_hybrid (transfer_id, hybrid_device) VALUES (?, ?)").bind(id, JSON.stringify(body.hybrid_device)).run();
    return c.json(OK);
  });

  app.get(SignalPaths.senderHybrid(":id"), async (c) => {
    const id = c.req.param("id") ?? "";
    const row = await c.env.DB.prepare("SELECT hybrid_device FROM transfer_hybrid WHERE transfer_id = ?").bind(id).first<{ hybrid_device: string }>();
    if (!row) throw Errors.notFound();
    return c.json({ hybrid_device: JSON.parse(row.hybrid_device) });
  });

  app.post(SignalPaths.claimHybrid(":id", ":cid"), async (c) => {
    const id = c.req.param("id") ?? "";
    const cid = c.req.param("cid") ?? "";
    const token = requireBearer(c);
    if (transferIdFromClaimToken(token) !== id) throw Errors.unauthorized("claim token is for a different transfer");
    const body = (await jsonBody(c)) as { hybrid_device?: unknown };
    if (!body.hybrid_device) throw Errors.badRequest("hybrid device required");
    await c.env.DB.prepare(
      "INSERT INTO claim_hybrid (transfer_id, claim_id, hybrid_device, wrap) VALUES (?, ?, ?, NULL) ON CONFLICT(transfer_id, claim_id) DO UPDATE SET hybrid_device = excluded.hybrid_device",
    )
      .bind(id, cid, JSON.stringify(body.hybrid_device))
      .run();
    return c.json(OK);
  });

  app.get(SignalPaths.claimHybrid(":id", ":cid"), async (c) => {
    await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const cid = c.req.param("cid") ?? "";
    const row = await c.env.DB.prepare("SELECT hybrid_device FROM claim_hybrid WHERE transfer_id = ? AND claim_id = ?")
      .bind(id, cid)
      .first<{ hybrid_device: string }>();
    if (!row) throw Errors.notFound("incompatible-recipient");
    return c.json({ hybrid_device: JSON.parse(row.hybrid_device) });
  });

  app.post(SignalPaths.hybridApprove(":id", ":cid"), async (c) => {
    const id = c.req.param("id") ?? "";
    const cid = c.req.param("cid") ?? "";
    const auth = await deviceAuth(c);
    const body = (await jsonBody(c)) as { wrap?: string; uv?: UvEvidence };
    if (!body.wrap || !body.uv) throw Errors.badRequest("wrap and uv required");
    let wrap: Uint8Array;
    try {
      wrap = fromB64url(body.wrap);
    } catch {
      throw Errors.badRequest("wrap must be base64url");
    }
    if (wrap.length <= 1024) throw Errors.badRequest("classical wraps cannot carry a hybrid transfer");
    if (wrap.length > SignalLimits.maxHybridWrapBytes) throw Errors.tooLarge("hybrid wrap too large");
    if (body.uv.kind === "device") {
      if (!HARDWARE_PROTECTIONS.includes(auth.protection)) throw Errors.forbidden("device user verification requires a hardware-protected key; use a passkey");
    } else {
      await verifyAssertion(c.env, relyingParty(c.env, c.req.url), auth.fp, approvalAction(id, cid, wrap), body.uv);
    }
    unwrap(await transferStub(c.env, id).approve(auth.fp, cid, toB64url(utf8(HYBRID_WRAP_MARKER))));
    await c.env.DB.prepare("UPDATE claim_hybrid SET wrap = ? WHERE transfer_id = ? AND claim_id = ?").bind(body.wrap, id, cid).run();
    return c.json(OK);
  });

  app.get(SignalPaths.hybridClaimWrap(":id", ":cid"), async (c) => {
    const id = c.req.param("id") ?? "";
    const cid = c.req.param("cid") ?? "";
    const token = requireBearer(c);
    if (transferIdFromClaimToken(token) !== id) throw Errors.unauthorized("claim token is for a different transfer");
    const row = await c.env.DB.prepare("SELECT wrap FROM claim_hybrid WHERE transfer_id = ? AND claim_id = ?").bind(id, cid).first<{ wrap: string | null }>();
    if (!row?.wrap) throw Errors.notFound();
    c.header("cache-control", "no-store");
    return c.json({ wrap: row.wrap });
  });

  app.post(SignalPaths.placeFromTransfer(":id"), async (c) => {
    const auth = await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    if (!c.env.BUCKET_B) throw Errors.forbidden("independent site storage is not configured");
    const body = ((await jsonBody(c).catch(() => ({}))) ?? {}) as { device_consent?: boolean };
    if (body.device_consent === false) throw Errors.forbidden("2-of-3 recovery needs a consenting device shard");
    if (!c.env.BUCKET_D) throw Errors.forbidden("consenting device shard storage is not configured");
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.env.BUCKET.list({ prefix: `t/${id}/`, ...(cursor ? { cursor } : {}) });
      keys.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (keys.length === 0) throw Errors.notFound("transfer ciphertext is not stored yet");
    const objects = [];
    for (const key of keys) {
      const obj = await c.env.BUCKET.get(key);
      if (!obj) continue;
      objects.push({ key, bytes: new Uint8Array(await obj.arrayBuffer()) });
    }
    const ciphertext = packPlacedObjects(objects);
    const destinations = defaultDestinations({
      siteA: "site-a",
      siteB: "site-b",
      deviceDomain: `device-${auth.fp}`,
    });
    const k = 2;
    const n = destinations.length;
    const placed = encodePlacement(ciphertext, destinations, {
      transferId: id,
      k,
      n,
      accessExpires: nowSeconds() + 30 * 86400,
    });
    const used = await c.env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM shards s JOIN placements p ON p.transfer_id = s.transfer_id WHERE p.owner_fp = ?")
      .bind(auth.fp)
      .first<{ n: number }>();
    if ((used?.n ?? 0) + ciphertext.length > PLACEMENT_QUOTA_BYTES) throw Errors.forbidden("quota");
    const physical = placed.manifest.physicalExpires;
    await c.env.DB.prepare(
      "INSERT INTO placements (transfer_id, owner_fp, manifest, k, n, hold, access_expires, physical_expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, auth.fp, JSON.stringify(placed.manifest), placed.manifest.k, placed.manifest.n, 0, placed.manifest.accessExpires, physical, nowSeconds())
      .run();
    for (const slot of placed.manifest.slots) {
      await c.env.DB.prepare("INSERT INTO shards (transfer_id, slot, domain, kind, digest, bytes) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, slot.index, slot.domain, slot.kind, slot.digest, slot.bytes)
        .run();
      await putShard(siteBucket(c.env, slot.domain, slot.kind), shardKey(id, slot.index), placed.shards[slot.index]!, physical);
      await c.env.DB.prepare("UPDATE shards SET stored_at = ? WHERE transfer_id = ? AND slot = ?").bind(nowSeconds(), id, slot.index).run();
    }
    return c.json({ transfer_id: id, k: placed.manifest.k, n: placed.manifest.n, have: placed.manifest.slots.map((s) => s.index) }, 201);
  });

  app.get(SignalPaths.placement(":id"), async (c) => {
    await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const row = await c.env.DB.prepare("SELECT manifest, k, n, hold, access_expires, physical_expires FROM placements WHERE transfer_id = ?")
      .bind(id)
      .first<{ manifest: string; k: number; n: number; hold: number; access_expires: number; physical_expires: number }>();
    if (!row) throw Errors.notFound();
    const stored = await c.env.DB.prepare("SELECT slot FROM shards WHERE transfer_id = ? AND stored_at IS NOT NULL").bind(id).all<{ slot: number }>();
    return c.json({ manifest: JSON.parse(row.manifest), have: stored.results.map((s) => s.slot), hold: Boolean(row.hold) });
  });

  app.post(SignalPaths.repairPlacement(":id"), async (c) => {
    const auth = await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const placement = await c.env.DB.prepare("SELECT owner_fp, manifest, physical_expires FROM placements WHERE transfer_id = ?")
      .bind(id)
      .first<{ owner_fp: string; manifest: string; physical_expires: number }>();
    if (!placement) throw Errors.notFound();
    if (placement.owner_fp !== auth.fp) throw Errors.forbidden();
    const manifest = JSON.parse(placement.manifest) as PlacementManifest;
    const recovered = [];
    const have: number[] = [];
    for (const slot of manifest.slots) {
      const bucket = siteBucket(c.env, slot.domain, slot.kind);
      const obj = await bucket.get(shardKey(id, slot.index));
      if (!obj) continue;
      recovered.push({ index: slot.index, bytes: new Uint8Array(await obj.arrayBuffer()) });
      have.push(slot.index);
    }
    const missing = missingShards(manifest, have);
    if (missing.length === 0) return c.json({ repaired: 0 });
    const repaired = repairPlacement(manifest, recovered);
    for (const slot of missing) {
      const meta = repaired.manifest.slots.find((s) => s.index === slot)!;
      await putShard(siteBucket(c.env, meta.domain, meta.kind), shardKey(id, slot), repaired.shards[slot]!, placement.physical_expires);
      await c.env.DB.prepare("UPDATE shards SET stored_at = ?, digest = ?, bytes = ? WHERE transfer_id = ? AND slot = ?")
        .bind(nowSeconds(), meta.digest, repaired.shards[slot]!.length, id, slot)
        .run();
    }
    await c.env.DB.prepare("UPDATE placements SET manifest = ? WHERE transfer_id = ?").bind(JSON.stringify(repaired.manifest), id).run();
    return c.json({ repaired: missing.length });
  });

  app.put(SignalPaths.assist(":id"), async (c) => {
    const auth = await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const body = ((await jsonBody(c).catch(() => ({}))) ?? {}) as { control?: string };
    if (typeof body.control !== "string" || body.control.length === 0) throw Errors.badRequest("control required");
    let bytes: Uint8Array;
    try {
      bytes = fromB64url(body.control);
    } catch {
      throw Errors.badRequest("control must be base64url");
    }
    if (bytes.length > ASSISTED_CONTROL_MAX_BYTES) throw Errors.tooLarge("assisted control too large");
    await c.env.DB.prepare(
      "INSERT INTO assist_control (stream_id, fp, control, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(stream_id) DO UPDATE SET fp = excluded.fp, control = excluded.control, updated_at = excluded.updated_at",
    )
      .bind(id, auth.fp, body.control, nowSeconds())
      .run();
    return c.json(OK);
  });

  app.get(SignalPaths.assist(":id"), async (c) => {
    await deviceAuth(c);
    const id = c.req.param("id") ?? "";
    const row = await c.env.DB.prepare("SELECT control FROM assist_control WHERE stream_id = ?").bind(id).first<{ control: string }>();
    if (!row) throw Errors.notFound();
    return c.json({ control: row.control });
  });
}

export async function sweepShards(env: Env, now = nowSeconds()): Promise<number> {
  const due = await env.DB.prepare("SELECT transfer_id, manifest FROM placements WHERE hold = 0 AND physical_expires <= ? LIMIT 200")
    .bind(now)
    .all<{ transfer_id: string; manifest: string }>();
  let removed = 0;
  for (const row of due.results) {
    const manifest = JSON.parse(row.manifest) as PlacementManifest;
    for (const slot of manifest.slots) {
      await siteBucket(env, slot.domain, slot.kind).delete(shardKey(row.transfer_id, slot.index)).catch(() => undefined);
    }
    await env.DB.prepare("DELETE FROM shards WHERE transfer_id = ?").bind(row.transfer_id).run();
    await env.DB.prepare("DELETE FROM placements WHERE transfer_id = ?").bind(row.transfer_id).run();
    removed++;
  }
  return removed;
}

export { encodePlacement, verifyInvitation, recoverPlacementCore };
