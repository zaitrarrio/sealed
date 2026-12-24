/** Local hybrid device, invitations and vault libraries. Secrets stay in IndexedDB. */
import {
  bindHybridDevice,
  createHybridDevice,
  createInvitation,
  createPersonalLibrary,
  createSharedLibrary,
  generateHybridPrekey,
  invitationLink,
  type HybridPrekeyPublic,
  type HybridPrekeySecret,
  type InvitationRecord,
  type LibraryManifest,
  type StoredLibraryFile,
} from "@sealed/core";
import type { Device, PublicDevice } from "@sealed/core/enterprise/crypto";
import type { Vault, VaultRequest, VaultVote, VaultWithdrawal } from "@sealed/core/enterprise/vault";
import { rememberHandledPackage } from "@sealed/core";
import { kvGet, kvSet } from "./idb";
import { codeOrigin } from "./config";

const DEVICE = "signal-hybrid-device";
const PREKEYS = "signal-hybrid-prekeys";
const INVITES = "signal-invitations";
const LIBRARY = "signal-library";
const SHARED = "signal-shared-library";
const HANDLED = "signal-handled-packages";

export async function loadOrCreateHybridDevice(): Promise<Device> {
  const stored = await kvGet<Device>(DEVICE);
  if (stored?.public && stored.secret) return stored;
  const device = createHybridDevice();
  await kvSet(DEVICE, device);
  return device;
}

export async function hybridBinding() {
  const device = await loadOrCreateHybridDevice();
  return bindHybridDevice(device, "browser");
}

export async function registerDiscoverableAddress(client: { registerDirectory: (address: string, discoverable: boolean, hybridDevice: unknown) => Promise<unknown> }, address: string) {
  if (!address.trim()) return;
  const device = await loadOrCreateHybridDevice();
  await client.registerDirectory(address, true, device.public);
}

export async function ensureHybridPrekeys(): Promise<HybridPrekeyPublic[]> {
  const device = await loadOrCreateHybridDevice();
  const existing = (await kvGet<{ public: HybridPrekeyPublic; secret: HybridPrekeySecret }[]>(PREKEYS)) ?? [];
  const live = existing.filter((p) => p.public.expires > Date.now());
  while (live.length < 5) {
    live.push(generateHybridPrekey(device));
  }
  await kvSet(PREKEYS, live);
  return live.map((p) => p.public);
}

export interface StoredInvitation {
  id: string;
  record: InvitationRecord;
  secret: string;
  link: string;
  direction: "out" | "in";
}

export async function listInvitations(): Promise<StoredInvitation[]> {
  return (await kvGet<StoredInvitation[]>(INVITES)) ?? [];
}

export async function saveInvitation(item: StoredInvitation): Promise<void> {
  const all = await listInvitations();
  await kvSet(INVITES, [...all.filter((i) => i.id !== item.id), item]);
}

export async function makeOutgoingInvitation(address: string, note: string): Promise<StoredInvitation> {
  const device = await loadOrCreateHybridDevice();
  const created = createInvitation(device, { toAddress: address || null, note });
  const item: StoredInvitation = {
    id: created.record.id,
    record: created.record,
    secret: created.secret,
    link: invitationLink(codeOrigin(), created.record.id, created.secret),
    direction: "out",
  };
  await saveInvitation(item);
  return item;
}

export async function savePersonalFiles(files: { path: string; mediaType: string; bytes: Uint8Array }[]) {
  const device = await loadOrCreateHybridDevice();
  const created = await createPersonalLibrary(device, files);
  await kvSet(LIBRARY, created);
  return created;
}

export async function loadPersonalLibrary(): Promise<{ library: LibraryManifest; files: StoredLibraryFile[] } | null> {
  return (await kvGet(LIBRARY)) ?? null;
}

export async function publishHybridIdentity(client: { publishHybridDevice: (fp: string, hybridDevice: unknown) => Promise<unknown>; uploadHybridPrekeys: (fp: string, device: string, prekeys: unknown[]) => Promise<unknown> }, fingerprint: string) {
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
  return existing.find((p) => p.public.id === prekeyId)?.secret.device;
}

export interface StoredSharedLibrary {
  kind: "data" | "circle";
  threshold: number;
  vault: Vault;
  files: { id: string; ciphertext: Uint8Array }[];
  request: VaultRequest | null;
  votes: VaultVote[];
  withdrawals?: VaultWithdrawal[];
}

export async function saveSharedLibrary(
  kind: "data" | "circle",
  holders: PublicDevice[],
  files: { path: string; mediaType: string; bytes: Uint8Array }[],
) {
  const owner = await loadOrCreateHybridDevice();
  const threshold = kind === "circle" ? 3 : 2;
  const roster = holders.some((h) => h.id === owner.public.id) ? holders : [owner.public, ...holders];
  const created = await createSharedLibrary(owner, roster, threshold, files, { circle: kind === "circle" });
  const stored: StoredSharedLibrary = { kind, threshold, vault: created.vault, files: created.files, request: null, votes: [] };
  await kvSet(SHARED, stored);
  return created;
}

export async function loadSharedLibrary(): Promise<StoredSharedLibrary | null> {
  return (await kvGet<StoredSharedLibrary>(SHARED)) ?? null;
}

export async function saveSharedLibraryState(state: StoredSharedLibrary): Promise<void> {
  await kvSet(SHARED, state);
}

export async function listHandledPackages(): Promise<string[]> {
  return (await kvGet<string[]>(HANDLED)) ?? [];
}

export async function markPackageHandled(transferId: string): Promise<void> {
  await kvSet(HANDLED, rememberHandledPackage(await listHandledPackages(), transferId));
}
