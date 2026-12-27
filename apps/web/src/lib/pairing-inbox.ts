import { invitationLanding } from "./invitation-landing";
import { PairingWorkspace, contactFromPeer, ctEqual, type PairingNotice, type PairingView } from "@sealed/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { acceptedOrigins, codeOrigin } from "./config";
import { getContact, recordFromContact, replaceContact, saveContact } from "./contacts-store";
import { loadOrCreateHybridDevice } from "./hybrid-store";
import { watchContacts } from "./inbox";
import { requireStandardClient } from "./managed";
import { session, useSession } from "./session";
import { verifyOperation } from "./verify-operation";
import { kvCompareAndSet, kvDelete, kvGet, kvSet } from "./idb";

function workspace() {
  requireStandardClient();
  const { client, profile, keys } = session.getSnapshot();
  if (!keys) throw new Error("Unlock this device to start pairing.");
  return new PairingWorkspace({
    client, label: profile.label, key: keys.agreement, origin: codeOrigin(), get origins() { return acceptedOrigins(); },
    refresh: () => session.refreshOwnChain(), device: loadOrCreateHybridDevice, verify: verifyOperation,
    read: kvGet, write: kvSet, compareAndSet: kvCompareAndSet, remove: kvDelete,
    async remember(peer) {
      const record = recordFromContact(contactFromPeer(peer), peer.links);
      const prior = await getContact(record.id);
      if (prior) {
        const pinned = peer.chain.hashes[prior.pinnedSeq];
        if (prior.blocked || !pinned || !ctEqual(pinned, prior.pinnedHead) ||
            (prior.hybridDeviceId && prior.hybridDeviceId !== peer.hybridDeviceId)) {
          throw new Error("This contact’s verified keys changed. Review and remove the old contact before pairing again.");
        }
      }
      const current = session.getSnapshot();
      if (!current.active || current.client !== client) throw new Error("Device changed during pairing.");
      const next = { ...record, displayName: prior?.displayName ?? record.displayName,
        pairedAt: prior?.pairedAt ?? record.pairedAt, hybridDeviceId: peer.hybridDeviceId };
      if (prior) {
        if (!await replaceContact(prior, next)) {
          // A concurrent removal takes precedence over a delayed confirmation.
          if (!(await getContact(record.id))) return;
          throw new Error("This contact changed while pairing. Review the invitation again.");
        }
      } else {
        await saveContact(next);
      }
      await watchContacts();
    },
  });
}

export function usePairingWorkspace() {
  const { client, keys, profile } = useSession();
  return useMemo(() => keys ? workspace() : null, [client, keys, profile.label]);
}

/** Preserve an incoming link using the public agreement key while the protected routes are unmounted. */
export function useLockedInvitation(pathname: string, locked: boolean) {
  const pair = usePairingWorkspace();
  useEffect(() => {
    const id = /^\/i\/([A-Za-z0-9_-]{22})\/?$/.exec(pathname)?.[1];
    if (locked && id && pair) {
      // A storage failure is retried by the invitation screen after unlock.
      void invitationLanding.persist(id, pair).catch(() => undefined);
    }
  }, [pathname, locked, pair]);
}

function reason(e: unknown) {
  return e instanceof Error ? e.message : "Could not check this invitation.";
}

export function usePairingInbox() {
  const { presence } = useSession();
  const pair = usePairingWorkspace();
  const [items, setItems] = useState<PairingNotice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const current = useRef(0);
  const refresh = useCallback(() => {
    if (!pair) return;
    const token = ++current.current;
    void pair.inbox().then((items) => {
      if (current.current === token) { setItems(items); setError(null); }
    }).catch((e) => { if (current.current === token) setError(reason(e)); });
  }, [pair]);
  useEffect(() => {
    setItems([]);
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 12_000);
    window.addEventListener("focus", refresh);
    return () => { ++current.current; clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [refresh]);
  useEffect(() => {
    const off = presence?.on((frame) => { if (frame.type === "mailbox") refresh(); });
    const reconnect = presence?.onStatus((status) => { if (status === "open") refresh(); });
    return () => { off?.(); reconnect?.(); };
  }, [presence, refresh]);
  return { items, error, refresh };
}

export function useInvitation(id: string, code: string | null) {
  const pair = usePairingWorkspace();
  const { presence } = useSession();
  const [view, setView] = useState<PairingView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const captured = useRef<string | null>(null);
  const [version, reload] = useState(0);
  const refresh = useCallback(() => reload((n) => n + 1), []);
  useEffect(() => presence?.on((frame) => {
    if (frame.type === "mailbox" && !inFlight.current) refresh();
  }), [presence, refresh]);

  useEffect(() => {
    if (!pair) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      if (!pair || disposed) return;
      if (inFlight.current) { timer = setTimeout(update, 1000); return; }
      try {
        if (!code) await invitationLanding.persist(id, pair);
        if (code && captured.current !== code) {
          await pair.capture(code, id);
          captured.current = code;
        }
        if (disposed) return;
        const result = await pair.load(id);
        if (disposed) return;
        if (inFlight.current) { timer = setTimeout(update, 1000); return; }
        setError(null);
        setView(result);
        if (result.exchange.state === "pending" || result.exchange.state === "accepted") {
          const left = Math.max(500, result.exchange.record.expiresAt - Date.now());
          timer = setTimeout(update, Math.min(left, 5000));
        }
      } catch (e) {
        if (!disposed) { setView(undefined); setError(reason(e)); }
      }
    }
    void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [pair, id, code, version]);

  async function run(task: () => Promise<void>, shouldReload = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await task();
      if (shouldReload) { setView(undefined); refresh(); }
    } catch (e) {
      setError(reason(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const act = (action: Parameters<PairingWorkspace["act"]>[1]) =>
    run(async () => { if (pair && view) await pair.act(view, action); }, true);
  return { pair, view, busy, error, refresh, run, act };
}
