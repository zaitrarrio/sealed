/** Local hybrid device and vault libraries for the native apps. */
import {
  bindHybridDevice,
  createHybridDevice,
  type HybridPrekeyPublic,
  type HybridPrekeySecret,
} from "@sealed/core";
import type { Device } from "@sealed/core/enterprise/crypto";
import { rememberHandledPackage } from "@sealed/core";
import { mayHavePendingDelivery, replenishHybridPrekeys, type LocalPrekey } from "@sealed/core/signal/prekey-pool";
import { kvGet, kvCompareAndSet } from "./storage";

const DEVICE = "signal-hybrid-device";
const PREKEYS = "signal-hybrid-prekeys";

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
  return bindHybridDevice(device, "software");
}

export async function ensureHybridPrekeys(consumed?: string): Promise<HybridPrekeyPublic[]> {
  return replenishHybridPrekeys(await loadOrCreateHybridDevice(), {
    read: () => kvGet<LocalPrekey[]>(PREKEYS),
    commit: (matches, next) => kvCompareAndSet<LocalPrekey[]>(PREKEYS, matches, next),
  }, consumed);
}

export async function publishHybridIdentity(
  client: { publishHybridDevice: (fp: string, hybridDevice: unknown) => Promise<unknown>; uploadHybridPrekeys: (fp: string, device: string, prekeys: unknown[]) => Promise<unknown> },
  fingerprint: string,
) {
  const device = await loadOrCreateHybridDevice();
  await client.publishHybridDevice(fingerprint, device.public);
  const prekeys = await ensureHybridPrekeys();
  await client.uploadHybridPrekeys(fingerprint, device.public.id, prekeys);
}

export async function lookupContactHybrid(client: { lookupHybridDevice: (fp: string) => Promise<unknown> }, fp: string) {
  const r = (await client.lookupHybridDevice(fp)) as { hybrid_device: Device["public"] };
  return r.hybrid_device;
}

export async function hybridPrekeyOpener(prekeyId: string | null): Promise<Device | undefined> {
  if (!prekeyId) return undefined;
  const existing = (await kvGet<{ public: HybridPrekeyPublic; secret: HybridPrekeySecret }[]>(PREKEYS)) ?? [];
  return existing.find((p) => p.public.id === prekeyId && mayHavePendingDelivery(p))?.secret.device;
}

export async function savePersonalFiles(files: { path: string; mediaType: string; bytes: Uint8Array }[]) {
  const { vaultRepository } = await import("./vault-picker");
  return (await vaultRepository()).addFiles(files);
}

const HANDLED = "signal-handled-packages";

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
