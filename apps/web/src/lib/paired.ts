/**
 * Paired mode orchestration (spec §6.3–6.4): contact refresh with fork blocking, send (live when the contact has
 * a device online, else stored; live falls back to stored automatically), and the inbox.
 */
import { resolveHybridSender } from "@sealed/core/protocol/hybrid-targets";
import { recordSent } from "./activity";
import { requireStandardClient } from "./managed";
import {
  ChainError,
  activeDevices,
  fromB64url,
  decodeHybridWrap,
  receivePaired,
  receiveHybridPaired,
  refreshContactChain,
  sendToContact,
  toB64url,
  type ChainState,
  type EnvelopeInput,
  type MailboxItem,
  type PairedMailboxItem,
  type Manifest,
} from "@sealed/core";
import { cachedChain, getContact, replaceContact, toContact, type ContactRecord } from "./contacts-store";
import { LiveStall, LiveUnconfirmed, sendLive } from "./live";
import type { ReceiveSink } from "./received";
import { session } from "./session";

export class ContactBlocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactBlocked";
  }
}

/**
 * Refreshes a contact's chain from the relay and verifies it extends both the pin and every link this browser
 * verified before. A fork marks the contact blocked (persisted) and throws ContactBlocked.
 */
export async function refreshContact(record: ContactRecord): Promise<{ record: ContactRecord; chain: ChainState }> {
  if (record.blocked) throw new ContactBlocked(record.blocked.reason);
  const { client } = session.getSnapshot();
  const cached = cachedChain(record) ?? undefined;
  let chain: ChainState;
  let links: Uint8Array[];
  try {
    ({ chain, links } = await refreshContactChain(client, toContact(record), cached));
  } catch (e) {
    if (e instanceof ChainError || (e instanceof Error && /fork|pinned/i.test(e.message))) {
      const reason = `${record.displayName}'s identity no longer matches what you verified in person. Sending is blocked until you pair again.`;
      const blocked: ContactRecord = { ...record, blocked: { reason, at: Date.now() } };
      await replaceContact(record, blocked);
      throw new ContactBlocked(reason);
    }
    throw e;
  }
  const before = cached ? activeDevices(cached).map((d) => d.label) : [];
  const after = activeDevices(chain).map((d) => d.label);
  const added = after.filter((l) => !before.includes(l));
  const next: ContactRecord = {
    ...record,
    chainLinks: links.map(toB64url),
    ...(cached && added.length > 0 ? { notice: `${record.displayName} added ${added.length === 1 ? "a new device" : "new devices"}: ${added.join(", ")}` } : {}),
  };
  if (!await replaceContact(record, next)) throw new ContactBlocked("Contact changed during refresh. Check their identity and try again.");
  return { record: next, chain };
}

export type SendRoute = "live" | "stored";

export interface SendProgress {
  route: SendRoute;
  phase: "connecting" | "sending" | "fallback" | "done";
  bytes: number;
  total: number;
  note?: string;
}

/**
 * Sends files to a contact. `auto` tries a live connection when a device is online, then falls back to the
 * inbox. `inbox` always stores the delivery so it shows up in the receiver's inbox with no scan.
 */
export async function sendToPairedContact(fp: string, files: () => EnvelopeInput[], opts: { onProgress: (p: SendProgress) => void; signal?: AbortSignal; source?: string; delivery?: "auto" | "inbox"; checkRelease?: () => Promise<void> }): Promise<{ route: SendRoute; transferId: string; manifest: Manifest }> {
  requireStandardClient();
  const { requireHybridWrites } = await import("./hybrid-writes");
  requireHybridWrites();
  const s = session.getSnapshot();
  if (!s.keys || !s.chain || !s.profile.fingerprint) throw new Error("This browser needs an identity to send to contacts.");
  const record = await getContact(fp);
  if (!record) throw new Error("Unknown contact.");
  const { chain: recipient } = await refreshContact(record);
  if (activeDevices(recipient).length === 0) throw new Error(`${record.displayName} has no active devices.`);
  const self = await session.refreshOwnChain();
  const checkRelease = async () => {
    requireHybridWrites();
    const current = session.getSnapshot();
    if (!current.active || current.client !== s.client) throw new Error("This device is no longer active.");
    if (opts.signal?.aborted) throw new Error("Send cancelled.");
    const contact = await getContact(fp);
    if (!contact || contact.blocked || contact.hybridDeviceId !== record.hybridDeviceId ||
        contact.pairedAt !== record.pairedAt || toB64url(contact.pinnedHead) !== toB64url(record.pinnedHead)) {
      throw new ContactBlocked("Contact changed. Check their identity and try again.");
    }
    await opts.checkRelease?.();
  };
  await checkRelease();
  const fingerprint = fromB64url(s.profile.fingerprint);
  const total = files().reduce((a, f) => a + f.size, 0);

  const online = s.presence?.online.get(fp) ?? 0;
  // Live currently builds an in-memory envelope. Large files stay on the streaming mailbox path.
  const canLive = online > 0 && s.presence?.status === "open" && typeof RTCPeerConnection === "function" && total <= 64 * 1024 * 1024;
  if (opts.delivery === "auto" && !canLive) {
    opts.onProgress({ route: "stored", phase: "fallback", bytes: 0, total,
      note: total > 64 * 1024 * 1024 ? "Files over 64 MiB use Inbox delivery." : "Live unavailable. Using Inbox delivery." });
  }
  if (opts.delivery !== "inbox" && canLive && s.presence) {
    opts.onProgress({ route: "live", phase: "connecting", bytes: 0, total });
    try {
      const r = await sendLive({
        client: s.client,
        presence: s.presence,
        checkRelease,
        keys: s.keys,
        self: { fingerprint, label: s.profile.label, chain: self },
        recipient,
        files: files(),
        ...(opts.source ? { source: opts.source } : {}),
        onProgress: (b, t) => opts.onProgress({ route: "live", phase: "sending", bytes: b, total: t }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      opts.onProgress({ route: "live", phase: "done", bytes: total, total });
      void recordSent(r.transferId, "delivered", fp).catch(() => undefined);
      return { route: "live", transferId: r.transferId, manifest: r.manifest };
    } catch (e) {
      if (opts.signal?.aborted || e instanceof LiveUnconfirmed) throw e;
      const why = e instanceof LiveStall ? e.message : "the live connection failed";
      opts.onProgress({ route: "stored", phase: "fallback", bytes: 0, total, note: `Switching to stored delivery (${why}).` });
    }
  }
  opts.onProgress({ route: "stored", phase: "sending", bytes: 0, total });
  const hybridStore = await import("./hybrid-store");
  const hybridSender = await hybridStore.ensurePublishedDevice(s.client, s.profile.fingerprint);
  await checkRelease();
  const r = await sendToContact({
    signal: opts.signal, checkRelease,
    onSelfCopyFailure: () => opts.onProgress({ route: "stored", phase: "done", bytes: total, total, note: "Queued for your contact. Some of your other devices could not receive a copy." }),
    client: s.client,
    recipient,
    self,
    files: files(),
    sender: { keys: s.keys, label: s.profile.label, fingerprint },
    hybrid: { sender: hybridSender, recipientPin: record.hybridDeviceId },
    ...(opts.source ? { source: opts.source } : {}),
    onProgress: (b, t) => opts.onProgress({ route: "stored", phase: "sending", bytes: b, total: t }),
  });
  opts.onProgress({ route: "stored", phase: "done", bytes: total, total });
  void recordSent(r.transferId, "queued", fp, r.expiresAt).catch(() => undefined);
  void import("./place-share").then(({ placeShare }) => placeShare(s.client, r.transferId)).catch(() => undefined);
  return { route: "stored", transferId: r.transferId, manifest: r.manifest };
}

/** The verified chain of a mailbox item's sender: a pinned contact, or this identity (self-copies). */
export async function senderChainFor(item: MailboxItem): Promise<{ chain: ChainState; name: string }> {
  const s = session.getSnapshot();
  if (s.profile.fingerprint && item.sender_fp === s.profile.fingerprint) {
    return { chain: await session.refreshOwnChain(), name: "You (another device)" };
  }
  const record = await getContact(item.sender_fp);
  if (!record) throw new ContactBlocked("This delivery is from someone you have not paired with.");
  const { chain } = await refreshContact(record);
  return { chain, name: record.displayName };
}

/** Downloads one inbox item into `sink`, then replenishes prekeys. */
export async function openInboxItem(item: PairedMailboxItem, sink: ReceiveSink, onProgress: (done: number, total: number) => void, onManifest?: (m: Manifest) => void): Promise<Manifest> {
  requireStandardClient();
  const s = session.getSnapshot();
  if (!s.keys || !session.prekeys) throw new Error("device keys are not loaded");
  if (!s.active) throw new Error("revoked-device");
  const { chain } = await senderChainFor(item);
  const wrapBytes = fromB64url(item.wrap);
  if (item.hybridTarget || wrapBytes.length > 1024) {
    const hybridStore = await import("./hybrid-store");
    const recipient = await hybridStore.loadOrCreateHybridDevice();
    let pin: string | undefined;
    if (s.profile.fingerprint !== item.sender_fp) {
      await session.refreshOwnChain();
      const contact = await getContact(item.sender_fp);
      if (!contact || contact.blocked) throw new ContactBlocked("Verify the contact before opening.");
      pin = contact.hybridDeviceId;
    }
    if (!session.getSnapshot().active || session.getSnapshot().client !== s.client) throw new Error("revoked-device");
    const signer = item.hybridTarget ? item.sender_device : undefined;
    const sender = await resolveHybridSender(s.client, chain, decodeHybridWrap(wrapBytes).packet.sender, pin, signer);
    const prekeyOpener = await hybridStore.hybridPrekeyOpener(item.prekey_id);
    const hybridManifest = await receiveHybridPaired({
      client: s.client,
      item: { ...item, device: item.hybridTarget ?? item.sender_device, sender_device: signer },
      recipient,
      sender: sender.device,
      requireSigner: sender.signingPublicKey,
      ...(prekeyOpener ? { prekeyOpener } : {}),
      device: s.keys,
      sink,
      handled: await hybridStore.listHandledPackages(),
      deviceActive: s.active,
      onHandled: (id) => hybridStore.markPackageHandled(id),
      onManifest: m => {
        if (!m.signature || !m.sender?.fingerprint || toB64url(m.sender.fingerprint) !== item.sender_fp ||
            !activeDevices(chain).some(d => toB64url(d.signingPublicKey) === toB64url(m.sender!.signingPublicKey))) {
          throw new ContactBlocked("File was not signed by an active device of this sender.");
        }
        onManifest?.(m);
      },
      onProgress,
    });
    if (item.prekey_id && s.profile.fingerprint) {
      const fp = s.profile.fingerprint;
      void hybridStore.ensureHybridPrekeys(item.prekey_id).then(keys =>
        s.client.uploadHybridPrekeys(fp, recipient.public.id, keys)).catch(() => undefined);
    }
    void session.maintainPrekeys().catch(() => undefined);
    return hybridManifest;
  }
  const mediumTermKeys = (await session.prekeys.mediumTermKeys()).map(({ id, key }) => ({ id, key }));
  const manifest = await receivePaired({
    client: s.client,
    item,
    device: s.keys,
    senderChain: chain,
    mediumTermKeys,
    prekeys: session.prekeys,
    sink,
    ...(onManifest ? { onManifest } : {}),
    onProgress,
  });
  void session.maintainPrekeys().catch(() => undefined);
  return manifest;
}
