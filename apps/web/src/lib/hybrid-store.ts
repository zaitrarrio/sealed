/** Local hybrid device and vault libraries. Secrets stay in IndexedDB. */
import {
  bindHybridDevice,
  createHybridDevice,
  type RelayClient,
  type ChainState,
  type HybridPrekeyPublic,
  type HybridPrekeySecret,
} from "@sealed/core";
import { lookupHybridTargets } from "@sealed/core/protocol/hybrid-targets";
import type { Device } from "@sealed/core/enterprise/crypto";
import { rememberHandledPackage } from "@sealed/core";
import { mayHavePendingDelivery, replenishHybridPrekeys, type LocalPrekey } from "@sealed/core/signal/prekey-pool";
import { kvGet, kvCompareAndSet } from "./idb";

const DEVICE = "signal-hybrid-device";
const PREKEYS = "signal-hybrid-prekeys";
const HANDLED = "signal-handled-packages";

export async function loadOrCreateHybridDevice(): Promise<Device> {
  const stored = await kvGet<Device>(DEVICE);
  if (stored?.public && stored.secret) return stored;
  const device = createHybridDevice();
  if (await kvCompareAndSet(DEVICE, value => value === undefined, device)) return device;
  const current = await kvGet<Device>(DEVICE);
  if (!current?.public || !current.secret) throw new Error("This device’s hybrid keys are unavailable.");
  return current;
}

export async function hybridBinding() {
  const device = await loadOrCreateHybridDevice();
  return bindHybridDevice(device, "browser");
}

export async function ensureHybridPrekeys(consumed?: string): Promise<HybridPrekeyPublic[]> {
  return replenishHybridPrekeys(await loadOrCreateHybridDevice(), {
    read: () => kvGet<LocalPrekey[]>(PREKEYS),
    commit: (matches, next) => kvCompareAndSet<LocalPrekey[]>(PREKEYS, matches, next),
  }, consumed);
}

export async function savePersonalFiles(files: { path: string; mediaType: string; bytes: Uint8Array }[]) {
  const { vaultRepository } = await import("./vault-picker");
  return (await vaultRepository()).addFiles(files);
}

// Enrollment, presence reconnects and an immediate first send can overlap.
// Await publication of the signed binding before using this device as sender.
const publishing = new WeakMap<RelayClient, Promise<Device>>();
export function ensurePublishedDevice(client: RelayClient, fingerprint: string) {
  const existing = publishing.get(client);
  if (existing) return existing;
  const publication = loadOrCreateHybridDevice().then(async device => {
    await client.publishHybridDevice(fingerprint, device.public);
    return device;
  });
  publishing.set(client, publication);
  void publication.catch(() => publishing.delete(client));
  return publication;
}

export async function publishHybridIdentity(client: RelayClient, fingerprint: string) {
  const device = await ensurePublishedDevice(client, fingerprint);
  const prekeys = await ensureHybridPrekeys();
  await client.uploadHybridPrekeys(fingerprint, device.public.id, prekeys);
}

/** Vault authorization remains pinned to an individual custodian, even if
 * the custodian's identity also has additional signed devices. */
export async function lookupContactHybrid(client: RelayClient, chain: ChainState, pin: string) {
  const targets = await lookupHybridTargets(client, chain, pin);
  const target = targets.find(t => t.device.id === pin);
  if (!target) throw new Error("The pinned device is no longer available.");
  return target.device;
}

export async function hybridPrekeyOpener(prekeyId: string | null): Promise<Device | undefined> {
  if (!prekeyId) return undefined;
  const existing = (await kvGet<{ public: HybridPrekeyPublic; secret: HybridPrekeySecret }[]>(PREKEYS)) ?? [];
  return existing.find((p) => p.public.id === prekeyId && mayHavePendingDelivery(p))?.secret.device;
}

export async function listHandledPackages(): Promise<string[]> {
  return (await kvGet<string[]>(HANDLED)) ?? [];
}

export async function markPackageHandled(transferId: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const ids = await listHandledPackages();
    if (ids.includes(transferId)) return;
    const saved = await kvCompareAndSet<string[]>(HANDLED, (current = []) =>
      ids.length === current.length && ids.every((id, i) => id === current[i]), rememberHandledPackage(ids, transferId));
    if (saved) return;
  }
  throw new Error("Could not update the received file list.");
}
