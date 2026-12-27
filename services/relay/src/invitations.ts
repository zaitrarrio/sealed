import {
  CreateInvitationRequest, InvitationActionRequest, SignalPaths, checkPairingConfirmation, checkPairingOffer,
  compress, fromB64url, invitationSecretMatches, toB64url, verifyInvitation, type PairingExchange, type RemoteOffer,
} from "@sealed/core";
import type { Hono } from "hono";
import { deviceAuth, hasDeviceSignature, jsonBody, type AppContext, type AppEnv } from "./auth";
import type { DeviceAuth } from "./identity-do";
import { Errors, HttpError } from "./http";
import { isB64Id, nowSeconds } from "./util";

interface Row {
  id: string;
  from_fp: string;
  to_fp: string | null;
  record: string;
  state: PairingExchange["state"];
  expires_at: number;
  sender_offer: string | null;
  recipient_offer: string | null;
  sender_confirmation: string | null;
  recipient_confirmation: string | null;
}

function current(row: Pick<Row, "state" | "expires_at">) {
  if ((row.state === "pending" || row.state === "accepted") && row.expires_at <= nowSeconds()) return "expired";
  return row.state;
}

function exchange(row: Row): PairingExchange {
  return {
    record: JSON.parse(row.record),
    state: current(row),
    sender: row.sender_offer && JSON.parse(row.sender_offer),
    recipient: row.recipient_offer && JSON.parse(row.recipient_offer),
    senderConfirmation: row.sender_confirmation,
    recipientConfirmation: row.recipient_confirmation,
  };
}

async function load(c: AppContext): Promise<Row> {
  const id = c.req.param("id") ?? "";
  if (!isB64Id(id, 16)) throw Errors.notFound();
  const row = await c.env.DB.prepare("SELECT * FROM invitations WHERE id = ?").bind(id).first<Row>();
  if (!row) throw Errors.notFound("Unknown invitation");
  c.header("cache-control", "no-store");
  return row;
}

function checkSigner(auth: DeviceAuth, record: PairingExchange["record"], offer: RemoteOffer, sender?: RemoteOffer) {
  try {
    const code = checkPairingOffer(record, offer, sender);
    if (offer.signer !== auth.signingPublicKey || toB64url(code.fingerprint) !== auth.fp || code.headSeq > auth.headSeq) {
      throw new Error();
    }
  } catch {
    throw Errors.forbidden("Pairing offer does not match this device");
  }
}

async function requireActive(c: AppContext, fp: string, offer: RemoteOffer) {
  const active = await c.env.IDENTITY.getByName(fp).activeDeviceIds();
  if (!active?.includes(toB64url(compress(fromB64url(offer.signer))))) throw Errors.forbidden("Pairing device revoked");
}

const changed = () => Errors.conflict("This invitation changed or was already used. Refresh its status.");

/** The signed invitation is immutable. Each state change has one conditional write, including the last vote. */
export function mountInvitations(app: Hono<AppEnv>) {
  app.post(SignalPaths.invitations(), async (c) => {
    const auth = await deviceAuth(c);
    const parsed = CreateInvitationRequest.safeParse(await jsonBody(c));
    if (!parsed.success) throw Errors.badRequest("Invalid invitation");
    const { record, sender } = parsed.data;
    try {
      verifyInvitation(record, record.fromDevice);
    } catch {
      throw Errors.badRequest("Invalid or expired invitation");
    }
    if (sender) checkSigner(auth, record, sender);
    const dest = record.toAddress
      ? await c.env.DB.prepare("SELECT fp FROM directory WHERE address = ? AND discoverable = 1")
          .bind(record.toAddress).first<{ fp: string }>()
      : null;
    if (record.toAddress && !dest) throw Errors.notFound("No discoverable contact at that address. Leave it blank to share a link.");
    if (dest?.fp === auth.fp) throw Errors.conflict("You cannot pair with yourself.");
    const result = await c.env.DB.prepare(
      "INSERT OR IGNORE INTO invitations (id, from_fp, to_address, to_fp, secret_hash, record, state, created_at, expires_at, sender_offer) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
    ).bind(record.id, auth.fp, record.toAddress, dest?.fp ?? null, record.linkSecretHash, JSON.stringify(record),
      Math.floor(record.createdAt / 1000), Math.floor(record.expiresAt / 1000), sender ? JSON.stringify(sender) : null).run();
    if (!result.meta.changes) throw changed();
    if (dest) await c.env.IDENTITY.getByName(dest.fp).nudgePairing().catch(() => undefined);
    return c.json({ id: record.id, expires_at: record.expiresAt }, 201);
  });

  // Preserve the original list shape for older readers.
  app.get(SignalPaths.invitationInbox(), async (c) => {
    const auth = await deviceAuth(c);
    const rows = await c.env.DB.prepare(
      "SELECT record FROM invitations WHERE (to_fp = ? OR from_fp = ?) AND state = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 50",
    ).bind(auth.fp, auth.fp, nowSeconds()).all<{ record: string }>();
    c.header("cache-control", "no-store");
    return c.json({ invitations: rows.results.map((r) => JSON.parse(r.record)) });
  });

  app.get(SignalPaths.pairingFeed(), async (c) => {
    const auth = await deviceAuth(c);
    const rows = await c.env.DB.prepare(
      "SELECT id, state, from_fp, expires_at, sender_confirmation, recipient_confirmation FROM invitations WHERE to_fp = ? OR from_fp = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(auth.fp, auth.fp).all<Row>();
    c.header("cache-control", "no-store");
    return c.json({ items: rows.results.map((row) => ({
      id: row.id, state: current(row), sender: auth.fp === row.from_fp,
      confirmed: Boolean(auth.fp === row.from_fp ? row.sender_confirmation : row.recipient_confirmation),
      expiresAt: row.expires_at * 1000,
    })) });
  });

  app.get(SignalPaths.invitation(":id"), async (c) => {
    const auth = hasDeviceSignature(c) ? await deviceAuth(c) : null;
    const row = await load(c);
    const value = exchange(row);
    if (value.state !== "pending" && (!auth || (auth.fp !== row.from_fp && auth.fp !== row.to_fp))) {
      throw new HttpError(410, "expired", value.state === "expired" ? "Invitation expired" : "Invitation closed or already used");
    }
    return c.json(value);
  });

  app.post(SignalPaths.invitation(":id"), async (c) => {
    const auth = await deviceAuth(c);
    const parsed = InvitationActionRequest.safeParse(await jsonBody(c));
    if (!parsed.success) throw Errors.badRequest("Unsupported invitation action. Update Sealed and try again.");
    const body = parsed.data;
    const row = await load(c);
    const value = exchange(row);
    if (value.state === "expired") throw new HttpError(410, "expired", "Invitation expired");
    const sender = auth.fp === row.from_fp;
    const db = c.env.DB;
    let update: D1PreparedStatement;
    if (body.action === "cancel" || body.action === "replace") {
      if (!sender && !(body.action === "cancel" && value.state === "accepted" && auth.fp === row.to_fp)) throw Errors.forbidden();
      update = db.prepare("UPDATE invitations SET state = ? WHERE id = ? AND state IN ('pending','accepted') AND expires_at > unixepoch()")
        .bind(body.action === "cancel" ? "cancelled" : "replaced", row.id);
    } else if (body.action === "accept" || body.action === "decline") {
      if (value.state !== "pending") throw changed();
      if (sender || (row.to_fp && row.to_fp !== auth.fp) || !invitationSecretMatches(value.record, body.secret)) {
        throw Errors.forbidden("This invitation is not for this identity or the link is incomplete.");
      }
      if (body.action === "accept") {
        if (!value.sender) throw Errors.conflict("Ask for a new invitation from an updated client.");
        checkSigner(auth, value.record, body.recipient, value.sender);
        await requireActive(c, row.from_fp, value.sender);
      }
      update = db.prepare("UPDATE invitations SET state = ?, to_fp = ?, recipient_offer = ? WHERE id = ? AND state = 'pending' AND expires_at > unixepoch()")
        .bind(body.action === "accept" ? "accepted" : "declined", auth.fp, body.action === "accept" ? JSON.stringify(body.recipient) : null, row.id);
    } else {
      if (value.state !== "accepted" || !value.sender || !value.recipient || !row.to_fp) throw changed();
      const role = sender ? "sender" : "recipient";
      if ((!sender && auth.fp !== row.to_fp) || value[role]?.signer !== auth.signingPublicKey) throw Errors.forbidden();
      try {
        checkPairingConfirmation(value, role, body.confirmation);
      } catch {
        throw Errors.forbidden("Invalid pairing confirmation");
      }
      await requireActive(c, sender ? row.to_fp : row.from_fp, sender ? value.recipient : value.sender);
      const mine = sender ? "sender_confirmation" : "recipient_confirmation";
      const other = sender ? "recipient_confirmation" : "sender_confirmation";
      update = db.prepare(`UPDATE invitations SET ${mine} = ?, state = CASE WHEN ${other} IS NULL THEN 'accepted' ELSE 'paired' END WHERE id = ? AND state = 'accepted' AND ${mine} IS NULL AND expires_at > unixepoch()`)
        .bind(body.confirmation, row.id);
    }
    if (!(await update.run()).meta.changes) throw changed();
    // D1 is authoritative. A dropped presence notification is repaired by the next feed read.
    const notify = sender ? row.to_fp : row.from_fp;
    if (notify) await c.env.IDENTITY.getByName(notify).nudgePairing().catch(() => undefined);
    return c.json({ ok: true });
  });
}
