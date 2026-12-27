/** Hybrid delivery keys are addressed by their public ID and owned by an
 * authenticated identity-chain signer. Prekeys never become mailbox owners. */
import {
  HybridDeliverRequest, HybridDeviceAssociation, HybridPrekeyClaim, SignalLimits, SignalPaths,
  decodeHybridWrap, fromB64url, verifyHybridAssociation, verifyHybridPrekey,
  type HybridPrekeyPublic, type HybridWrap,
} from "@sealed/core";
import { validatePublic, type PublicDevice } from "@sealed/core/enterprise/crypto";
import type { Hono } from "hono";
import { deviceAuth, jsonBody, type AppEnv } from "./auth";
import type { Env } from "./env";
import { Errors, unwrap } from "./http";
import { FINGERPRINT_BYTES, TRANSFER_ID_BYTES, isB64Id, nowSeconds } from "./util";

interface Destination {
  chain_device: string;
  signer: string;
  hybrid_device: PublicDevice;
  signature: string | null;
}

async function destinations(env: Env, fp: string): Promise<Destination[]> {
  if (!isB64Id(fp, FINGERPRINT_BYTES)) throw Errors.notFound();
  const active = await env.IDENTITY.getByName(fp).activeDeviceIds();
  if (!active?.length) throw Errors.notFound("unknown identity");
  const { results } = await env.DB.prepare(
    "SELECT chain_device, signer, hybrid_device, signature FROM hybrid_associations WHERE fp = ? ORDER BY rowid",
  ).bind(fp).all<Omit<Destination, "hybrid_device"> & { hybrid_device: string }>();
  if (results.length) {
    return results.filter(d => active.includes(d.chain_device))
      .map(d => ({ ...d, hybrid_device: JSON.parse(d.hybrid_device) as PublicDevice }));
  }
  // Old singleton registrations lack a chain signature. Preserve v2 reads
  // only when the identity has *never* had another possible owner.
  if (active.length !== 1) return [];
  const old = await env.DB.prepare(
    "SELECT hybrid_device FROM hybrid_devices WHERE fp = ? AND NOT EXISTS (SELECT 1 FROM devices WHERE fp = ? AND dsk_id != ?)",
  ).bind(fp, fp, active[0]!).first<{ hybrid_device: string }>();
  if (!old) return [];
  return [{ chain_device: active[0]!, signer: "", hybrid_device: JSON.parse(old.hybrid_device), signature: null }];
}

function readWrap(encoded: string): HybridWrap {
  if (encoded.length > Math.ceil(SignalLimits.maxHybridWrapBytes * 4 / 3)) throw Errors.tooLarge("hybrid wrap too large");
  try {
    const bytes = fromB64url(encoded);
    if (bytes.length <= 1024 || bytes.length > SignalLimits.maxHybridWrapBytes) throw new Error();
    return decodeHybridWrap(bytes);
  } catch {
    throw Errors.badRequest("malformed hybrid wrap");
  }
}

/** Historical rows can address an ephemeral prekey ID instead of the owner.
 * GET and DELETE must use the exact same ownership test. */
const OWN_MAIL = `recipient_fp = ? AND acknowledged = 0 AND (
  recipient_device = ? OR (recipient_device IS NULL AND (
    device = ? OR EXISTS (
      SELECT 1 FROM hybrid_prekeys p
      WHERE p.fp = hybrid_mailbox.recipient_fp AND p.device = ? AND p.prekey_id = hybrid_mailbox.prekey_id
        AND json_extract(p.bundle, '$.deviceId') = hybrid_mailbox.device
    )
  ))
)`;

export function mountHybridDelivery(app: Hono<AppEnv>): void {
  app.put(SignalPaths.identityDevice(":fp"), async c => {
    const auth = await deviceAuth(c, { maxBody: 16_384 });
    const fp = c.req.param("fp") ?? "";
    if (auth.fp !== fp) throw Errors.forbidden();
    const body = await jsonBody(c);
    const parsed = HybridDeviceAssociation.safeParse(body);
    let device: PublicDevice;
    let signature: string | null = null;
    if (parsed.success) {
      const a = parsed.data;
      if (a.fp !== fp || a.signer !== auth.signingPublicKey) throw Errors.forbidden("wrong chain signer");
      try { verifyHybridAssociation(a); } catch { throw Errors.badRequest("invalid hybrid association"); }
      device = a.hybrid_device;
      signature = a.signature;
    } else {
      // The legacy authenticated PUT had exactly one field. Never treat a
      // failed signature as a v2 registration, or erase an existing proof.
      if (!body || typeof body !== "object" || Object.keys(body).join() !== "hybrid_device") {
        throw Errors.badRequest("invalid hybrid association");
      }
      device = (body as { hybrid_device: PublicDevice }).hybrid_device;
      try { validatePublic(device); } catch { throw Errors.badRequest("malformed hybrid device"); }
    }
    const result = await c.env.DB.prepare(
      `INSERT INTO hybrid_associations (fp, chain_device, signer, hybrid_id, hybrid_device, signature)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(fp, chain_device) DO UPDATE SET signature = COALESCE(excluded.signature, signature)
         WHERE hybrid_id = excluded.hybrid_id
       ON CONFLICT(fp, hybrid_id) DO NOTHING`,
    ).bind(fp, auth.deviceId, auth.signingPublicKey, device.id, JSON.stringify(device), signature).run();
    if (!result.meta.changes) throw Errors.conflict("hybrid key already bound to a different device");
    return c.json({ ok: true });
  });

  app.get(SignalPaths.identityDevices(":fp"), async c => {
    await deviceAuth(c);
    const fp = c.req.param("fp") ?? "";
    const targets = await destinations(c.env, fp);
    c.header("cache-control", "no-store");
    return c.json({ devices: targets.filter(d => d.signature).map(({ signer, hybrid_device, signature }) =>
      ({ fp, signer, hybrid_device, signature })) });
  });

  app.get(SignalPaths.identityDevice(":fp"), async c => {
    await deviceAuth(c);
    const first = (await destinations(c.env, c.req.param("fp") ?? ""))[0];
    if (!first) throw Errors.notFound("incompatible-recipient");
    c.header("cache-control", "no-store");
    return c.json({ hybrid_device: first.hybrid_device });
  });

  app.post(SignalPaths.hybridPrekeys(":fp"), async c => {
    const auth = await deviceAuth(c, { maxBody: 20 * SignalLimits.maxHybridPrekeyBytes + 1024 });
    if (auth.fp !== c.req.param("fp")) throw Errors.forbidden();
    const body = await jsonBody(c) as { device?: string; prekeys?: HybridPrekeyPublic[] } | null;
    if (!body?.device || !Array.isArray(body.prekeys) || body.prekeys.length > 20) throw Errors.badRequest("prekeys required");
    const owner = (await destinations(c.env, auth.fp)).find(d => d.chain_device === auth.deviceId);
    if (!owner || owner.hybrid_device.id !== body.device) throw Errors.forbidden("wrong prekey owner");
    const statements = body.prekeys.map(prekey => {
      const encoded = JSON.stringify(prekey);
      if (encoded.length > SignalLimits.maxHybridPrekeyBytes || !prekey?.id || !isB64Id(prekey.id, 8) ||
          !Number.isSafeInteger(prekey.expires)) throw Errors.badRequest("malformed hybrid prekey");
      try { verifyHybridPrekey(owner.hybrid_device, prekey); } catch { throw Errors.badRequest("invalid hybrid prekey"); }
      return c.env.DB.prepare(
        "INSERT OR IGNORE INTO hybrid_prekeys (fp, device, prekey_id, bundle, expires_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(auth.fp, owner.hybrid_device.id, prekey.id, encoded, Math.floor(prekey.expires / 1000));
    });
    const results = statements.length ? await c.env.DB.batch(statements) : [];
    return c.json({ uploaded: results.reduce((sum, r) => sum + r.meta.changes, 0) });
  });

  app.post(SignalPaths.hybridClaimPrekeys(":fp"), async c => {
    const auth = await deviceAuth(c, { maxBody: 1024 });
    const fp = c.req.param("fp") ?? "";
    const claim = HybridPrekeyClaim.safeParse(await jsonBody(c));
    if (!claim.success) throw Errors.badRequest("invalid prekey target");
    const targets = await destinations(c.env, fp);
    const target = claim.data.device ? targets.find(d => d.hybrid_device.id === claim.data.device) : targets[0];
    if (!target) throw Errors.conflict("target device unavailable");
    const row = await c.env.DB.prepare(
      `UPDATE hybrid_prekeys SET claimed = 1, claimed_by = ? WHERE rowid = (
        SELECT rowid FROM hybrid_prekeys WHERE fp = ? AND device = ? AND claimed = 0 AND expires_at > ?
        ORDER BY expires_at LIMIT 1) RETURNING device, bundle`,
    ).bind(auth.deviceId, fp, target.hybrid_device.id, nowSeconds()).first<{ device: string; bundle: string }>();
    if (!row) throw Errors.notFound("no hybrid prekeys");
    return c.json({ device: row.device, prekey: JSON.parse(row.bundle) });
  });

  app.post(SignalPaths.hybridMailbox(":fp"), async c => {
    const auth = await deviceAuth(c, { maxBody: 1_500_000 });
    const fp = c.req.param("fp") ?? "";
    const parsed = HybridDeliverRequest.safeParse(await jsonBody(c));
    if (!parsed.success || !isB64Id(parsed.data.transfer_id, TRANSFER_ID_BYTES)) throw Errors.badRequest("invalid delivery");
    const body = parsed.data;
    const transfer = c.env.TRANSFER.getByName(body.transfer_id);
    const { expiresAt } = unwrap(await transfer.grant(auth.fp, fp, [], auth.deviceId));
    const own = await destinations(c.env, auth.fp);
    const sender = own.find(d => d.chain_device === auth.deviceId);
    if (!sender) throw Errors.forbidden("publish this device first");
    const targets = auth.fp === fp ? own : await destinations(c.env, fp);
    const now = nowSeconds();
    const routes = new Set<string>();
    const writes = [];
    for (const w of body.wraps) {
      const wrap = readWrap(w.wrap);
      if (wrap.mode !== "paired" || wrap.transferId !== body.transfer_id || wrap.prekeyId !== w.prekey_id ||
          !Number.isSafeInteger(wrap.expires) || wrap.expires <= Date.now() ||
          wrap.packet?.sender !== sender.hybrid_device.id || wrap.packet.recipient !== wrap.recipient) {
        throw Errors.badRequest("hybrid wrap does not match delivery");
      }
      let ownerId = w.device;
      if (w.prekey_id !== null) {
        if (!isB64Id(w.prekey_id, 8)) throw Errors.badRequest("invalid prekey ID");
        // Legacy writers used the ephemeral key ID in both fields.
        const prekey = await c.env.DB.prepare(
          `SELECT device FROM hybrid_prekeys WHERE fp = ? AND prekey_id = ? AND claimed = 1 AND expires_at > ?
           AND (claimed_by = ? OR claimed_by IS NULL) AND json_extract(bundle, '$.deviceId') = ?
           AND (device = ? OR ? = ?)`,
        ).bind(fp, w.prekey_id, now, auth.deviceId, wrap.recipient, w.device, w.device, wrap.recipient).first<{ device: string }>();
        if (!prekey) throw Errors.conflict("prekey unavailable for this device");
        ownerId = prekey.device;
      } else if (wrap.recipient !== w.device) {
        throw Errors.badRequest("wrong recipient");
      }
      const target = targets.find(d => d.hybrid_device.id === ownerId);
      if (!target) throw Errors.conflict("target device unavailable");
      if (routes.has(target.chain_device)) throw Errors.badRequest("duplicate target device");
      routes.add(target.chain_device);
      writes.push(c.env.DB.prepare(
        `INSERT INTO hybrid_mailbox (transfer_id, recipient_fp, device, recipient_device, sender_fp, sender_device,
          prekey_id, wrap, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(transfer_id, recipient_fp, device) DO NOTHING`,
      ).bind(body.transfer_id, fp, ownerId, target.chain_device, auth.fp, sender.signature ? auth.signingPublicKey : null,
        w.prekey_id, w.wrap, now, Math.min(expiresAt, Math.ceil(wrap.expires / 1000))));
    }
    // Validate the full batch before granting or publishing any row. Only the
    // addressed chain keys may download. The batch commits all rows together.
    unwrap(await transfer.grant(auth.fp, fp, [...routes], auth.deviceId));
    let results;
    try {
      results = await c.env.DB.batch(writes);
    } catch (e) {
      if (e instanceof Error && e.message.includes("UNIQUE constraint failed")) throw Errors.conflict("prekey already used");
      throw e;
    }
    const changed = [...routes].filter((_, i) => results[i]?.meta.changes);
    if (changed.length) await c.env.IDENTITY.getByName(fp).nudgeMailbox(body.transfer_id, changed);
    return c.json({ ok: true });
  });

  app.get(SignalPaths.myHybridMailbox(), async c => {
    const auth = await deviceAuth(c);
    const owner = (await destinations(c.env, auth.fp)).find(d => d.chain_device === auth.deviceId);
    c.header("cache-control", "no-store");
    if (!owner) return c.json({ items: [] });
    const id = owner.hybrid_device.id;
    const rows = await c.env.DB.prepare(
      `SELECT transfer_id, sender_fp, sender_device, prekey_id, wrap, created_at, expires_at FROM hybrid_mailbox
       WHERE ${OWN_MAIL} AND expires_at > ? ORDER BY created_at`,
    ).bind(auth.fp, auth.deviceId, id, id, nowSeconds()).all<{ sender_device: string | null }>();
    return c.json({ items: rows.results.map(({ sender_device, ...rest }) =>
      ({ ...rest, device: id, ...(sender_device ? { sender_device } : {}) })) });
  });

  app.delete(SignalPaths.myHybridMailboxItem(":transferId"), async c => {
    const auth = await deviceAuth(c);
    const transferId = c.req.param("transferId") ?? "";
    if (!isB64Id(transferId, TRANSFER_ID_BYTES)) throw Errors.notFound();
    const owner = (await destinations(c.env, auth.fp)).find(d => d.chain_device === auth.deviceId);
    if (owner) {
      // Erase the bytes, retaining an empty tombstone against delivery retries.
      const id = owner.hybrid_device.id;
      await c.env.DB.prepare(`UPDATE hybrid_mailbox SET wrap = '', acknowledged = 1 WHERE ${OWN_MAIL} AND transfer_id = ?`)
        .bind(auth.fp, auth.deviceId, id, id, transferId).run();
    }
    return c.json({ ok: true });
  });
}
