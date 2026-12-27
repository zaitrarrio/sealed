import {
  VAULT_KEY, VaultExchange, VaultRepository, activeDevices, compress, toB64url, vaultStatus,
  type PersonalLibrary, type SealedIndex, type SharedState, type VaultIndex,
} from "@sealed/core";
import { validatePublic } from "@sealed/core/enterprise/crypto";
import { listContacts } from "./contacts-store";
import { loadOrCreateHybridDevice, lookupContactHybrid } from "./hybrid-store";
import { requireHybridWrites } from "./hybrid-writes";
import { kvCompareAndSet, kvGet } from "./storage";
import { requireStandardClient } from "./managed";
import { refreshContact } from "./paired";
import { session } from "./session";
import { verifyOperation } from "./verify-operation";

export async function vaultRepository() {
  requireStandardClient();
  const { client, active } = session.getSnapshot();
  if (!active) throw new Error("Vault access needs an active device.");
  return new VaultRepository(await loadOrCreateHybridDevice(), {
    active: () => session.getSnapshot().active && session.getSnapshot().client === client,
    read: () => kvGet<SealedIndex>(VAULT_KEY),
    legacy: async () => ({
      personal: await kvGet<PersonalLibrary>("signal-library"),
      shared: await kvGet<SharedState>("signal-shared-library"),
    }),
    commit: async (generation, next) => {
      const saved = await kvCompareAndSet<SealedIndex>(VAULT_KEY,
        prior => generation === 0 ? prior === undefined : prior?.generation === generation, next);
      if (!saved) throw new Error("Vault changed. Refresh before continuing.");
    },
    confirm: verifyOperation,
    writable: requireHybridWrites,
  });
}

export async function listSendFiles() {
  const index = await (await vaultRepository()).read();
  return (index.personal?.library.entries ?? []).map(entry => ({
    id: entry.id, name: entry.path, size: entry.size, vaultName: "Personal", mediaType: entry.mediaType,
  }));
}

export async function readSendFile(id: string) {
  const repo = await vaultRepository();
  await session.refreshOwnChain();
  return (await repo.readFile(id)).bytes;
}

export async function vaultPeer(id: string) {
  const { client } = session.getSnapshot();
  const peers = (await listContacts()).filter(contact => contact.hybridDeviceId === id && !contact.blocked);
  if (peers.length !== 1) throw new Error("Pair the custodian again to verify their hybrid device.");
  const contact = peers[0]!;
  const { chain } = await refreshContact(contact);
  const devices = activeDevices(chain).map(d => toB64url(compress(d.signingPublicKey)));
  const key = await lookupContactHybrid(client, chain, id);
  validatePublic(key);
  if (key.id !== id || !devices.length) throw new Error("Custodian device changed. Verify it again.");
  return { fp: contact.id, public: key, activeDevices: devices };
}

export async function vaultExchange() {
  const { client } = session.getSnapshot();
  return new VaultExchange(await vaultRepository(), {
    resolve: vaultPeer,
    post: (fp, message) => client.deliverVaultEvent(fp, message),
    list: after => client.vaultEvents(after),
  });
}

let sync: Promise<VaultIndex> | null = null;
export function syncVaults() {
  if (!sync) sync = vaultExchange().then(exchange => exchange.sync()).finally(() => { sync = null; });
  return sync;
}

export async function listVaultTasks() {
  const index = await syncVaults();
  return index.items.flatMap(item => {
    const s = item.state;
    if (!s?.request) return [];
    const incoming = s.request.requester.id !== index.owner;
    const status = vaultStatus(s);
    if (incoming && (status !== "Waiting" || s.votes.some(v => v.voter === index.owner))) return [];
    if (!incoming && !["Waiting", "Ready", "Denied"].includes(status)) return [];
    return [{ id: item.id, title: (incoming ? "Review " : "") + item.name, incoming,
      detail: [s.request.change?.kind ?? s.request.action, status, s.votes.filter(v => v.approved).length + " of " + s.vault.threshold + " approvals"].join(" · ") }];
  });
}
