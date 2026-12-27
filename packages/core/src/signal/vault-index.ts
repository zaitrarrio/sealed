/** Local Signal vault catalog. A single CAS publishes a complete, sealed revision. */
import { concat, fromUtf8, utf8 } from "../bytes";
import { decode, encode, hash, open, random, seal, validatePublic, type Device, type Packet, type PublicDevice } from "../enterprise/crypto";
import { verifyVault, type Vault, type LibraryRequest as VaultRequest, type VaultVote, type VaultWithdrawal } from "../enterprise/vault";
import { createPersonalLibrary, createSharedLibrary, openPersonalFile, updatePersonalLibrary, verifyPersonalLibrary,
  type PersonalLibrary, type VaultFile } from "./vault-library";
import type { LibraryPatch } from "../enterprise/vault-content";
import type { AccessGrant } from "./contracts";
import { LIBRARY_FILE_MAX, LIBRARY_MAX_FILES } from "./limits";
import { VAULT_EVENT_LIMIT } from "../protocol/signal-api";
import { refuseInactiveDevice } from "./replay";

export interface SharedState {
  kind: "data" | "circle";
  threshold: number;
  vault: Vault;
  files: { id: string; ciphertext: Uint8Array }[];
  request: VaultRequest | null;
  votes: VaultVote[];
  withdrawals?: VaultWithdrawal[];
  consumed?: boolean;
  /** Only present in the proposing device's encrypted snapshot until resolution. */
  staged?: LibraryPatch;
  grants?: AccessGrant[];
  /** Active signing device that delivered each remote decision. */
  votedBy?: Record<string, string>;
}
export interface VaultItem {
  id: string;
  name: string;
  kind: SharedState["kind"];
  threshold: number;
  holders: PublicDevice[];
  state: SharedState | null;
  history: SharedState[];
}
export interface VaultIndex {
  version: 2;
  generation: number;
  owner: string;
  personal: PersonalLibrary | null;
  folders: string[];
  items: VaultItem[];
  log: { at: number; id: string; action: string }[];
  outbox: { id: string; vaultId?: string; to: string; packet: Packet; expiresAt: number }[];
  seen: string[];
}
export interface SealedIndex { version: 2; generation: number; nonce: string; chunks: Packet[] }
export interface VaultBackend {
  active(): boolean;
  read(): Promise<SealedIndex | undefined>;
  legacy(): Promise<{ personal?: PersonalLibrary; shared?: SharedState }>;
  commit(expected: number, next: SealedIndex): Promise<void>;
  confirm(action: string): Promise<void>;
  writable(): void;
}
export const VAULT_KEY = "signal-vault-index-v2";
const CHUNK = 8 * 1024 * 1024;
const context = (p: Omit<SealedIndex, "chunks">, n: number, i: number) =>
  "sealed/signal/vault-index/2/" + [p.generation, p.nonce, n, i].join("/");

function pack(device: Device, index: VaultIndex): SealedIndex {
  const bytes = utf8(JSON.stringify(index, (_, x) => x instanceof Uint8Array ? { $bytes: encode(x) } : x));
  const header = { version: 2 as const, generation: index.generation, nonce: encode(random(16)) };
  const chunks: Packet[] = [];
  const count = Math.ceil(bytes.length / CHUNK);
  try {
    for (let i = 0; i < count; i++) {
      chunks.push(seal(device, device.public, context(header, count, i), bytes.subarray(i * CHUNK, (i + 1) * CHUNK)));
    }
    return { ...header, chunks };
  } finally { bytes.fill(0); }
}

function unpack(device: Device, stored: SealedIndex): VaultIndex {
  if (stored.version !== 2 || !Number.isSafeInteger(stored.generation) || stored.generation <= 0 ||
      !stored.chunks.length || decode(stored.nonce).length !== 16) throw new Error("Unsupported vault catalog");
  const chunks = stored.chunks.map((p, i) => open(device, device.public, context(stored, stored.chunks.length, i), p));
  const bytes = concat(...chunks);
  try {
    const index = JSON.parse(fromUtf8(bytes), (_, x) =>
      x && typeof x.$bytes === "string" && Object.keys(x).length === 1 ? decode(x.$bytes) : x) as VaultIndex;
    if (index.generation !== stored.generation) throw new Error("Vault generation mismatch");
    validate(index, device.public);
    return index;
  } finally {
    for (const b of chunks) b.fill(0);
    bytes.fill(0);
  }
}

export function vaultName(value: string) {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > 180 ||
      /[\\/:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value) || value.endsWith(".")) {
    throw new Error("Choose a name without slashes, control characters, trailing dots or surrounding spaces.");
  }
  return value.normalize("NFC");
}
export function vaultPath(path: string) {
  if (typeof path !== "string" || path.length > 1024) throw new Error("Invalid path");
  return path.split("/").map(vaultName).join("/");
}
export function parentPath(path: string) { return path.split("/").slice(0, -1).join("/"); }

function checkPaths(paths: string[], folders: string[]) {
  const keys = [...paths, ...folders].map(p => vaultPath(p).toLowerCase());
  if (new Set(keys).size !== keys.length) throw new Error("That name is already in use.");
  for (const p of [...paths, ...folders]) {
    if (parentPath(p) && !folders.includes(parentPath(p))) throw new Error("Parent folder is missing.");
  }
}
function withParents(folders: string[], paths: string[]) {
  const result = new Set(folders);
  for (const p of paths) {
    for (let parent = parentPath(p); parent; parent = parentPath(parent)) result.add(parent);
  }
  return [...result];
}
export function checkPolicy(owner: PublicDevice, item: Pick<VaultItem, "kind" | "threshold" | "holders">) {
  const { holders, threshold, kind } = item;
  if (!["data", "circle"].includes(kind) || !Number.isInteger(threshold) || threshold < (kind === "circle" ? 3 : 2) ||
      threshold > holders.length || holders.length > 30 || !holders.some(h => h.id === owner.id)) {
    throw new Error("Include the owner. Choose at least two approvals for Data or three for Circle, up to the roster size.");
  }
  const seen = new Set<string>();
  for (const h of holders) {
    validatePublic(h);
    for (const k of [h.agreement, h.signing, h.kem]) {
      if (seen.has(k)) throw new Error("Custodians must be distinct.");
      seen.add(k);
    }
  }
}
function validate(index: VaultIndex, self: PublicDevice) {
  if (index.version !== 2 || index.owner !== self.id || !Array.isArray(index.items) || !Array.isArray(index.log) ||
      !Array.isArray(index.outbox) || !Array.isArray(index.seen)) throw new Error("Invalid vault index");
  if (index.personal) verifyPersonalLibrary(self, index.personal);
  checkPaths(index.personal?.library.entries.map(e => e.path) ?? [], index.folders);
  const names = new Set(["personal"]);
  const ids = new Set<string>();
  for (const item of index.items) {
    const name = vaultName(item.name).toLowerCase();
    if (ids.has(item.id) || names.has(name)) throw new Error("Duplicate vault");
    ids.add(item.id);
    names.add(name);
    const v = item.state?.vault;
    checkPolicy(v?.owner ?? self, item);
    if (v) {
      verifyVault(v, v.owner);
      const staged = item.state?.staged;
      const change = item.state?.request?.change;
      if (staged && (change?.kind !== "files" || hash(staged) !== change.commitment || v.owner.id !== self.id)) {
        throw new Error("Invalid staged change");
      }
      if (v.id !== item.id || item.threshold !== v.threshold || hash(item.holders) !== hash(v.holders) ||
          v.circle !== (item.kind === "circle") || !v.holders.some(h => h.id === self.id)) throw new Error("Invalid vault policy");
    }
  }
}

export type VaultRow = { id: string; name: string; path: string; type: "Folder" | "Image" | "Document" | "Other"; size: number; empty: boolean };
export function vaultRows(files: { id: string; path: string; size: number; mediaType: string }[], folders: string[] = []): VaultRow[] {
  const paths = files.map(f => f.path);
  const dirs = withParents(folders, paths);
  checkPaths(paths, dirs);
  const all = [...dirs, ...paths];
  return [
    ...dirs.map(path => ({ id: "dir:" + path, path, name: path.split("/").pop()!, type: "Folder" as const, size: 0,
      empty: !all.some(p => p.startsWith(path + "/")) })),
    ...files.map(f => ({ id: f.id, path: f.path, name: f.path.split("/").pop()!, size: f.size, empty: true,
      type: f.mediaType.startsWith("image/") ? "Image" as const :
        /^(text\/|application\/pdf)/.test(f.mediaType) ? "Document" as const : "Other" as const })),
  ];
}
export function browseVault(rows: VaultRow[], folder: string, query: string, filter: string, sort: string) {
  const q = query.trim().toLowerCase();
  const available = rows.filter(r => q ? true : parentPath(r.path) === folder);
  const matches = available.filter(r => (!q || r.path.toLowerCase().includes(q)) && (!filter || r.type === filter));
  matches.sort((a, b) => {
    const byType = sort === "Type" ? a.type.localeCompare(b.type) : Number(b.type === "Folder") - Number(a.type === "Folder");
    return byType || a.name.localeCompare(b.name) * (sort === "Z–A" ? -1 : 1);
  });
  return { matches, total: available.length };
}

export function findVault(index: VaultIndex, id: string) {
  const item = index.items.find(i => i.id === id);
  if (!item) throw new Error("Vault changed. Refresh and try again.");
  return item;
}
function checkFiles(files: VaultFile[]) {
  if (!files.length || files.length > LIBRARY_MAX_FILES || files.some(f =>
    !(f.bytes instanceof Uint8Array) || f.bytes.length > LIBRARY_FILE_MAX || typeof f.mediaType !== "string")) {
    throw new Error("Choose 1–256 files, each up to 16 MiB.");
  }
}

/** Leave room for the signed request, sender key, name, purpose and AEAD tag. */
export function requireReviewableVault(vault: Vault) {
  if (utf8(JSON.stringify(vault)).length + 18 * 1024 > VAULT_EVENT_LIMIT * 3 / 4) {
    throw new Error("The signed review packet would exceed 480 KiB. Choose fewer files or a smaller roster.");
  }
}

export class VaultRepository {
  constructor(readonly device: Device, readonly backend: VaultBackend) {}

  private async save(index: VaultIndex) {
    refuseInactiveDevice(this.backend.active());
    validate(index, this.device.public);
    await this.backend.commit(index.generation, pack(this.device, { ...index, generation: index.generation + 1 }));
  }

  async read(): Promise<VaultIndex> {
    refuseInactiveDevice(this.backend.active());
    const stored = await this.backend.read();
    if (stored !== undefined) return unpack(this.device, stored);
    const { personal, shared } = await this.backend.legacy();
    if (shared) verifyVault(shared.vault, this.device.public);
    const index: VaultIndex = {
      version: 2, generation: 0, owner: this.device.public.id, personal: personal ?? null,
      folders: withParents([], personal?.library.entries.map(e => e.path) ?? []),
      items: shared ? [{ id: shared.vault.id, kind: shared.kind, name: shared.kind === "circle" ? "Circle" : "Data",
        threshold: shared.threshold, holders: shared.vault.holders, state: shared, history: [] }] : [],
      log: [], seen: [], outbox: [],
    };
    try { await this.save(index); }
    catch (error) {
      const winner = await this.backend.read();
      if (!winner) throw error;
      return unpack(this.device, winner);
    }
    return { ...index, generation: 1 };
  }

  async update(generation: number, change: (index: VaultIndex) => Promise<void> | void, operation?: string) {
    const index = await this.read();
    if (index.generation !== generation) throw new Error("Vault changed. Refresh before continuing.");
    if (operation) await this.backend.confirm("vault/" + hash([index.owner, generation, operation]));
    await change(index);
    await this.save(index);
  }

  async addFiles(files: VaultFile[], expected?: number) {
    this.backend.writable();
    checkFiles(files);
    const index = await this.read();
    await this.update(expected ?? index.generation, async draft => {
      draft.folders = withParents(draft.folders, files.map(f => f.path));
      checkPaths([...(draft.personal?.library.entries.map(e => e.path) ?? []), ...files.map(f => f.path)], draft.folders);
      draft.personal = draft.personal ? updatePersonalLibrary(this.device, draft.personal, files, []) : await createPersonalLibrary(this.device, files);
    });
  }

  async addFolder(generation: number, path: string) {
    this.backend.writable();
    await this.update(generation, draft => { draft.folders.push(vaultPath(path)); });
  }

  async remove(generation: number, ids: string[]) {
    await this.update(generation, index => {
      const rows = vaultRows(index.personal?.library.entries ?? [], index.folders);
      if (!ids.length || ids.some(id => !rows.find(r => r.id === id)?.empty)) throw new Error("Select files or empty folders only.");
      index.folders = index.folders.filter(p => !ids.includes("dir:" + p));
      if (index.personal) index.personal = updatePersonalLibrary(this.device, index.personal, [], ids);
    });
  }

  async readFile(id: string): Promise<VaultFile> {
    const lib = (await this.read()).personal;
    const entry = lib?.library.entries.find(e => e.id === id);
    const file = lib?.files.find(f => f.id === id);
    if (!lib || !entry || !file) throw new Error("File no longer available in Personal.");
    return { path: entry.path, mediaType: entry.mediaType, bytes: openPersonalFile(this.device, lib.library, file) };
  }

  async draft(generation: number, name: string, kind: VaultItem["kind"], holders: PublicDevice[], threshold: number, edit?: string) {
    this.backend.writable();
    const id = edit ?? encode(random(24));
    const policy = { id, name: vaultName(name), holders, threshold, kind };
    checkPolicy(this.device.public, policy);
    await this.update(generation, index => {
      if (edit) {
        const item = findVault(index, edit);
        if (item.state || item.history.length) throw new Error("Protected vaults require a signed revision.");
        Object.assign(item, policy);
      } else index.items.push({ ...policy, state: null, history: [] });
      index.log.push({ at: Date.now(), id, action: edit ? "Updated draft" : "Created draft" });
    }, hash(policy));
    return id;
  }

  async discard(generation: number, id: string) {
    await this.update(generation, index => {
      const item = findVault(index, id);
      if (item.state || item.history.length || !item.holders.some(h => h.id === index.owner)) {
        throw new Error("Only empty, local drafts without dependencies can be deleted.");
      }
      index.items = index.items.filter(i => i.id !== id);
      index.log.push({ at: Date.now(), id, action: "Removed local draft" });
    }, "discard/" + id);
  }

  async protect(generation: number, id: string, files: VaultFile[]) {
    this.backend.writable();
    checkFiles(files);
    const paths = files.map(f => f.path);
    checkPaths(paths, withParents([], paths));
    let vaultId = "";
    await this.update(generation, async index => {
      const item = findVault(index, id);
      if (item.state || item.history.length) throw new Error("Protected vaults are read only.");
      const created = await createSharedLibrary(this.device, item.holders, item.threshold, files, { circle: item.kind === "circle" });
      created.libraryKey.fill(0);
      requireReviewableVault(created.vault);
      item.id = vaultId = created.vault.id;
      item.state = { vault: created.vault, files: created.files, kind: item.kind, threshold: item.threshold, request: null, votes: [] };
      for (const log of index.log) if (log.id === id) log.id = vaultId;
      index.log.push({ at: Date.now(), id: vaultId, action: "Protected files" });
    }, hash(["protect", id, files.map(f => [f.path, f.mediaType, hash(encode(f.bytes))])]));
    return vaultId;
  }
}
