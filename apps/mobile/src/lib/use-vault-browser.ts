import { AppState } from "react-native";
import { VaultBrowser } from "@sealed/core";
import { useEffect, useMemo, useReducer } from "react";
import { listContacts } from "./contacts-store";
import { lastPlacementId } from "./place-share";
import { appendReceipt } from "./receipts-store";
import { session, useSession } from "./session";
import { syncVaults, vaultExchange } from "./vault-picker";

export function useVaultBrowser(initial: string) {
  const { active, presence, client } = useSession();
  const [, notify] = useReducer(n => n + 1, 0);
  const browser = useMemo(() => new VaultBrowser({
    foreground: () => AppState.currentState === "active",
    exchange: vaultExchange, sync: syncVaults, receipt: appendReceipt,
    contacts: async () => (await listContacts()).flatMap(c => c.hybridDeviceId && !c.blocked ?
      [{ id: c.hybridDeviceId, name: c.displayName }] : []),
  }, notify, initial), [client, initial]);
  useEffect(() => {
    if (!active) return;
    browser.resume();
    void browser.refresh();
    const off = presence?.on(frame => { if (frame.type === "mailbox") void browser.refresh(); });
    const timer = setInterval(() => { void browser.refresh(); }, 15000);
    return () => { browser.dispose(); clearInterval(timer); off?.(); };
  }, [browser, active, presence]);
  const reader = browser.reader;
  const expiry = reader?.expiresAt ?? (browser.pending ? browser.state?.request?.expiresAt : undefined);
  useEffect(() => {
    if (!expiry) return;
    // A backward wall-clock adjustment cannot extend an existing read window.
    const timer = setTimeout(() => {
      if (reader && browser.reader === reader) browser.endReader();
      else browser.expire();
    }, Math.max(0, expiry - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [expiry, browser, reader]);
  return browser;
}

export async function recoverCiphertext() {
  const id = await lastPlacementId();
  if (!id) throw new Error("No previous placement on this device.");
  const client = session.getSnapshot().client;
  const { manifest, have } = await client.getPlacement(id) as { manifest: { k: number; n: number }; have: number[] };
  const packed = await client.recoverPlacement(id) as Uint8Array;
  await appendReceipt("delivery", id);
  return "Recovered " + packed.length + " encrypted bytes from the last transfer. Storage " +
    new Set(have).size + " of " + manifest.n + " shards (" + manifest.k + " required). Vault approvals are separate.";
}
