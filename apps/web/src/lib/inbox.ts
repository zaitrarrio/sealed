/**
 * Inbox state for this device: stored mailbox deliveries (spec §6.4.2) refreshed on presence "mailbox" frames,
 * and live transfers arriving over WebRTC (§6.4.3). Runs while the app is open and this browser is an active
 * device of an identity.
 */
import { activityHistory } from "./activity";
import { hybridInboxItem, incomingDeliveries, RelayError, type MailboxItem } from "@sealed/core";
import { liveDeliveryId, retryHybridAcknowledgements, stagedReceive } from "@sealed/core/signal/receive-commit";
import { ensurePublishedDevice, listHandledPackages, publishHybridIdentity } from "./hybrid-store";
import { useSyncExternalStore } from "react";
import { persistDelivery } from "./delivery-cache";
import { getContact, listContacts } from "./contacts-store";
import { startLiveReceiver, type IncomingLive } from "./live";
import { refreshContact } from "./paired";
import { ReceiveSink, type ReceivedFile } from "./received";
import { session } from "./session";

/** A stored delivery that arrived after this device had already loaded its inbox. */
export interface InboxArrival {
  id: string;
  senderFp: string;
}

export interface InboxState {
  items: MailboxItem[];
  loading: boolean;
  error: string | null;
  live: IncomingLive[];
  /** Files of completed live transfers, by live transfer id. */
  liveFiles: Record<string, ReceivedFile[]>;
  /** New mailbox deliveries to surface. The first load is a baseline and does not count. */
  arrivals: InboxArrival[];
  updatedAt: number;
}

let state: InboxState = { items: [], loading: false, error: null, live: [], liveFiles: {}, arrivals: [], updatedAt: 0 };
/** Transfer ids already seen. Null until the first successful mailbox load. */
let knownStored: Set<string> | null = null;
let refreshChain: Promise<void> = Promise.resolve();
/** Arrivals already handed to an inbox screen, so a remount does not open them twice. */
const claimedArrivals = new Set<string>();
const listeners = new Set<() => void>();
const liveSinks = new Map<string, ReceiveSink>();
let stopLive: (() => void) | null = null;
let stopPresence: (() => void) | null = null;
let attachedTo: unknown = null;

function set(patch: Partial<InboxState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useInbox(): InboxState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function refreshInbox(): Promise<void> {
  const run = refreshChain.then(loadMailbox, loadMailbox);
  refreshChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function loadMailbox(): Promise<void> {
  const s = session.getSnapshot();
  if (!s.active) return;
  set({ loading: true });
  try {
    const [{ items: classical }, hybrid] = await Promise.all([
      s.client.mailbox(),
      s.client.hybridMailbox().catch((error: unknown) => {
        if (error instanceof RelayError && error.status === 404) return { items: [] };
        throw error;
      }),
    ]);
    if (session.getSnapshot().client !== s.client || !session.getSnapshot().active) return;
    const handled = hybrid.items.length ? await listHandledPackages() : [];
    if (session.getSnapshot().client !== s.client || !session.getSnapshot().active) return;
    const committed = retryHybridAcknowledgements(hybrid.items, handled, id => s.client.ackHybridMailbox(id));
    const previous = new Map(state.items.map(item => [item.transfer_id, item.created_at]));
    const deliveries = [
      ...classical.filter(item => !committed.has(item.transfer_id)),
      ...hybrid.items.filter(item => !committed.has(item.transfer_id)).map(h =>
        hybridInboxItem(h, previous.get(h.transfer_id) ?? Math.floor(Date.now() / 1000))),
    ];
    // Prefer the authenticated hybrid entry when both readers report a transfer.
    const history = await activityHistory(s.profile.fingerprint ?? "local").catch(() => []);
    if (session.getSnapshot().client !== s.client || !session.getSnapshot().active) return;
    const items = incomingDeliveries([...new Map(deliveries.map(item => [item.transfer_id, item])).values()],
      history, s.profile.fingerprint ?? undefined);
    const fresh: InboxArrival[] = [];
    if (knownStored === null) {
      knownStored = new Set(items.map((item) => item.transfer_id));
    } else {
      for (const item of items) {
        if (knownStored.has(item.transfer_id)) continue;
        knownStored.add(item.transfer_id);
        fresh.push({ id: item.transfer_id, senderFp: item.sender_fp });
      }
    }
    set({
      items,
      loading: false,
      error: null,
      updatedAt: Date.now(),
      ...(fresh.length > 0 ? { arrivals: [...fresh, ...state.arrivals.filter((a) => !fresh.some((f) => f.id === a.id))] } : {}),
    });
  } catch (e) {
    set({ loading: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Hands one arrival to the inbox screen. Returns false if another screen already took it. */
export function claimArrival(id: string): boolean {
  if (claimedArrivals.has(id) || !state.arrivals.some((a) => a.id === id)) return false;
  claimedArrivals.add(id);
  set({ arrivals: state.arrivals.filter((a) => a.id !== id) });
  return true;
}

export function dismissArrival(id: string): void {
  claimedArrivals.add(id);
  set({ arrivals: state.arrivals.filter((a) => a.id !== id) });
}

export function removeInboxItem(transferId: string): void {
  set({ items: state.items.filter((i) => i.transfer_id !== transferId) });
}

const retaining = new WeakMap<ReceiveSink, ReturnType<typeof stagedReceive>>();
function releaseLiveSink(sink: ReceiveSink | undefined) {
  if (!sink) return;
  const job = retaining.get(sink);
  if (job) job.detach();
  else void sink.discard().catch(() => undefined);
}

export function dismissLive(id: string): void {
  const sink = liveSinks.get(id);
  liveSinks.delete(id);
  releaseLiveSink(sink);
  const liveFiles = { ...state.liveFiles };
  delete liveFiles[id];
  set({ live: state.live.filter((l) => l.id !== id), liveFiles });
}

/** Attaches to the session's presence socket (idempotent per socket). Call whenever the session changes. */
export function attachInbox(suspended = false): void {
  const s = session.getSnapshot();
  if (suspended || !s.active || !s.presence || !s.keys) {
    detach();
    return;
  }
  if (attachedTo === s.presence) return;
  detach();
  attachedTo = s.presence;
  const presence = s.presence;
  const onReconnect = presence.onStatus(status => {
    if (status === "open") {
      const fp = s.profile.fingerprint;
      if (!fp) return;
      void ensurePublishedDevice(s.client, fp).then(() => {
        if (attachedTo !== presence) return;
        void publishHybridIdentity(s.client, fp).catch(() => undefined);
        void refreshInbox();
      }, () => { if (attachedTo === presence) void refreshInbox(); });
    }
  });
  const off = presence.on((frame) => {
    if (frame.type === "mailbox") void refreshInbox();
  });
  stopPresence = () => { off(); onReconnect(); };
  if (typeof RTCPeerConnection === "function") {
    stopLive = startLiveReceiver({
      client: s.client,
      presence,
      keys: s.keys,
      resolveSender: async (fp) => {
        const rec = await getContact(fp);
        if (!rec || rec.blocked) return null;
        try {
          const { chain } = await refreshContact(rec);
          return { chain, displayName: rec.displayName };
        } catch {
          return null;
        }
      },
      makeSink: (id) => {
        const sink = new ReceiveSink();
        liveSinks.set(id, sink);
        return sink;
      },
      onUpdate: (t) => {
        if (attachedTo !== presence) return;
        const id = liveDeliveryId(t);
        const others = state.live.filter((l) => l.id !== t.id && l.id !== id);
        const patch: Partial<InboxState> = { live: [{ ...t, id }, ...others] };
        if (t.status === "done") {
          const sink = liveSinks.get(t.id);
          if (sink && !state.liveFiles[id]) {
            liveSinks.delete(t.id);
            liveSinks.set(id, sink);
            patch.liveFiles = { ...state.liveFiles, [id]: [...sink.files] };
            const job = stagedReceive(sink);
            retaining.set(sink, job);
            const warn = () => {
              if (job.attached) set({ error: "Could not retain a local copy of this live transfer. Save the files now." });
            };
            void persistDelivery(id, [...sink.files], t.fromFp, true)
              .then(cached => { if (!cached) warn(); }, warn)
              .finally(job.finish);
          }
        }
        set(patch);
      },
    });
  }
  void refreshInbox();
  void watchContacts();
}

/** Subscribes the presence socket to every pinned contact (call after pairing or removing a contact). */
export async function watchContacts(): Promise<void> {
  const presence = session.getSnapshot().presence;
  if (!presence) return;
  const contacts = await listContacts();
  presence.watch(contacts.filter((c) => !c.blocked).map((c) => c.id));
}

function detach(): void {
  knownStored = null;
  claimedArrivals.clear();
  for (const sink of liveSinks.values()) releaseLiveSink(sink);
  liveSinks.clear();
  set({ items: [], arrivals: [], live: [], liveFiles: {}, error: null, loading: false });
  stopLive?.();
  stopPresence?.();
  stopLive = null;
  stopPresence = null;
  attachedTo = null;
}
