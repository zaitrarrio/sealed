/** Storage-independent invitation flow for the standard web and native clients. */
import { fromB64url, toB64url } from "../bytes";
import { open, seal } from "../crypto/hpke";
import type { AgreementKey } from "../crypto/keys";
import type { Device } from "../enterprise/crypto";
import type { ChainState } from "../identity/sigchain";
import type { RelayClient } from "../protocol/client";
import type { ScannedPeer } from "../protocol/pairing";
import type { PairingExchange } from "../protocol/signal-api";
import { createInvitation, invitationAad, invitationLink, invitationSecretMatches, parseInvitationLink } from "./invitation";
import { INVITATION_TTL_MS } from "./limits";
import { checkPairingConfirmation, reviewInvitation, signPairingConfirmation, signPairingOffer } from "./remote-pairing";

interface Workspace {
  client: RelayClient;
  origin: string;
  origins: readonly string[];
  label: string;
  key: AgreementKey;
  refresh(): Promise<ChainState>;
  device(): Promise<Device>;
  verify(action: string): Promise<void>;
  remember(peer: ScannedPeer): Promise<void>;
  read<T>(key: string): Promise<T | undefined>;
  write<T>(key: string, value: T): Promise<void>;
  compareAndSet<T>(key: string, accepts: (current: T | undefined) => boolean, next: T): Promise<boolean>;
  remove(key: string): Promise<void>;
}

interface ProtectedLink {
  enc: Uint8Array;
  ciphertext: Uint8Array;
  id: string;
  expiresAt: number;
}

const pending = "pairing.pending.v1";
const reference = (id: string) => "pairing.link.v1." + id;
const confirmation = (id: string) => "pairing.confirmation.v1." + id;

export type PairingNotice = { id: string; title: string; detail: string; actionable: boolean };
export type PairingView = {
  exchange: PairingExchange;
  review?: Awaited<ReturnType<typeof reviewInvitation>>;
  link?: string;
};

export class PairingWorkspace {
  constructor(private readonly app: Workspace) {}

  private async protect(id: string, secret: string, expiresAt: number, incoming: boolean) {
    const wrapped = await seal({ recipientPublicKey: this.app.key.publicKey, info: invitationAad(id), plaintext: fromB64url(secret) });
    await this.app.write(reference(id), { id, expiresAt, ...wrapped });
    if (incoming) await this.app.write(pending, { id, expiresAt });
  }

  async forget(id: string) {
    await this.app.remove(reference(id));
    if ((await this.app.read<{ id: string }>(pending))?.id === id) await this.app.remove(pending);
  }

  async resume() {
    const item = await this.app.read<{id: string; expiresAt: number}>(pending);
    if (!item) return;
    if (item.expiresAt > Date.now()) return item.id;
    await this.forget(item.id);
  }

  async capture(link: string, expectedId?: string) {
    const { id, secret } = parseInvitationLink(link, this.app.origins);
    if (expectedId !== undefined && id !== expectedId) throw new Error("This link belongs to a different invitation.");
    await this.protect(id, secret, Date.now() + INVITATION_TTL_MS, true);
    return id;
  }

  private async secret(id: string) {
    const item = await this.app.read<ProtectedLink>(reference(id));
    if (!item || id !== item.id) return;
    if (item.expiresAt <= Date.now()) {
      await this.forget(id);
      return;
    }
    const bytes = await open({ ...item, recipientKey: this.app.key, info: invitationAad(id) });
    return toB64url(bytes);
  }

  private signer() {
    const identity = this.app.client.identity;
    if (!identity) throw new Error("Set up this device before pairing.");
    return identity.signing;
  }

  async create(address = "") {
    const signer = this.signer();
    const device = await this.app.device();
    const { record, secret } = createInvitation(device, { toAddress: address.trim() || null });
    const sender = await signPairingOffer(record, this.app.origin, await this.app.refresh(), signer, this.app.label, device.public.id);
    await this.protect(record.id, secret, record.expiresAt, false);
    await this.app.client.createInvitation(record, sender);
    return record.id;
  }

  async load(id: string): Promise<PairingView> {
    const exchange = await this.app.client.getInvitation(id).catch(async (e: unknown) => {
      if (e && typeof e === "object" && "status" in e && e.status === 410) await this.forget(id);
      throw e;
    });
    const { state, record } = exchange;
    if (record.id !== id) throw new Error("The invitation ID changed.");
    if (state !== "pending" && await this.app.read(reference(id))) await this.forget(id);
    if (state !== "pending" && state !== "accepted" && state !== "paired") {
      await this.app.remove(confirmation(id));
      return { exchange };
    }
    const review = await reviewInvitation(this.app.client, id, exchange);
    if (review.phase === "pending") {
      const secret = await this.secret(id);
      if (!secret) return { exchange, review };
      if (!invitationSecretMatches(record, secret)) {
        await this.forget(id);
        throw new Error("The invitation secret does not match. Reopen the original link.");
      }
      const stored = await this.app.read<ProtectedLink>(reference(id));
      if (stored && stored.expiresAt !== record.expiresAt) {
        await this.app.write(reference(id), { ...stored, expiresAt: record.expiresAt });
        if (!review.isSender) await this.app.write(pending, { id, expiresAt: record.expiresAt });
      }
      return { exchange, review, link: invitationLink(this.app.origin, id, secret) };
    }
    if (review.phase === "paired") {
      const expected = await this.app.read<string>(confirmation(id));
      // A consumed marker is never restored from the relay, even after contact removal.
      if (expected && expected === (review.isSender ? exchange.senderConfirmation : exchange.recipientConfirmation)) {
        await this.app.remember(review.peer);
        await this.app.remove(confirmation(id));
      }
    }
    return { exchange, review };
  }

  async act(view: PairingView, action: "accept" | "decline" | "cancel" | "replace" | "confirm") {
    const { review, exchange } = view;
    const { record, sender } = exchange;
    const { client } = this.app;
    const id = record.id;
    const signer = this.signer();
    if (action === "accept" || action === "decline") {
      const secret = await this.secret(id);
      if (!secret || !invitationSecretMatches(record, secret)) throw new Error("Reopen the original invitation link.");
      if (!sender || review?.phase !== "pending" || review.isSender) throw new Error("This invitation cannot be accepted.");
      if (action === "accept") {
        const device = await this.app.device();
        const recipient = await signPairingOffer(record, this.app.origin, await this.app.refresh(), signer, this.app.label, device.public.id, sender);
        await client.actOnInvitation(id, { action, recipient, secret });
      } else {
        await client.actOnInvitation(id, { action, secret });
      }
    } else if (action === "confirm") {
      if (review?.phase !== "accepted" || review.confirmed) throw new Error("No outstanding comparison.");
      await this.app.verify(`pair/${id}/${exchange.sender?.signature}/${exchange.recipient?.signature}`);
      // A request may have succeeded before its response was lost. Keep the same
      // local proof across retries so a second tab cannot displace an accepted one.
      const key = confirmation(id);
      let proof = await this.app.read<string>(key);
      if (!proof) {
        const candidate = await signPairingConfirmation(exchange, review.role, signer);
        const won = await this.app.compareAndSet(key, (prior) => prior === undefined, candidate);
        proof = won ? candidate : await this.app.read<string>(key);
      }
      if (!proof) throw new Error("Pairing changed on another screen. Refresh the invitation.");
      checkPairingConfirmation(exchange, review.role, proof);
      await client.actOnInvitation(id, { action, confirmation: proof });
    } else {
      await client.actOnInvitation(id, { action });
      await this.app.remove(confirmation(id));
    }
    await this.forget(id);
  }

  async inbox(): Promise<PairingNotice[]> {
    const { client } = this.app;
    const notices: PairingNotice[] = [];
    const waiting = await this.resume();
    if (client.identity) {
      const { items } = await client.pairingFeed();
      for (const item of items) {
        const { id, state, sender, confirmed } = item;
        if (state !== "pending" && await this.app.read(reference(id))) await this.forget(id);
        if (state === "paired" && await this.app.read(confirmation(id))) {
          try {
            await this.load(id);
          } catch {
            // A blocked contact or an unavailable chain must not hide other invitations.
            // Keep the proof. Opening this item retries verification and shows the specific error.
            notices.push({ id, title: "Review pairing", detail: "Contact could not be saved. Open to retry.", actionable: true });
            continue;
          }
        }
        if (state !== "accepted" && state !== "paired" && state !== "pending" && await this.app.read(confirmation(id))) await this.app.remove(confirmation(id));
        const compare = state === "accepted" && !confirmed;
        notices.push({
          id, title: compare ? "Compare pairing digits" : state === "paired" ? "Pairing confirmed" : sender ? "Invitation sent" : "Pairing invitation",
          detail: state === "accepted" ? confirmed ? "Waiting for their confirmation" : "Invitation accepted" : state,
          actionable: compare || (state === "pending" && !sender),
        });
      }
    }
    if (waiting && !notices.some((n) => n.id === waiting)) notices.unshift({
      id: waiting, title: "Resume invitation", detail: "Review before pairing", actionable: true,
    });
    return notices;
  }
}
