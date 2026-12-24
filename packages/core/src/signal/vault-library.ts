/**
 * Personal, Data and Circle libraries. Storage recovery and custodian approval
 * are independent counts. Circle always requires the owner.
 */
import { concat, fromUtf8, utf8 } from "../bytes";
import { aesGcmOpenSync, aesGcmSealSync, randomBytes, sha256 } from "../crypto/primitives";
import {
  decode,
  encode,
  open,
  seal,
  sign,
  validateDevice,
  verify,
  type Device,
  type Packet,
  type PublicDevice,
} from "../enterprise/crypto";
import { createVault, type Vault } from "../enterprise/vault";
import type { GrantPermission, RecoveryCounts } from "./contracts";
import { LIBRARY_FILE_MAX, LIBRARY_MAX_FILES, SIGNAL_CONTRACT_VERSION } from "./limits";

const LIB = "sealed/signal/library/1";

export type LibraryKind = "personal" | "data" | "circle";

export interface LibraryEntry {
  id: string;
  path: string;
  folder: string;
  size: number;
  mediaType: string;
  digest: string;
  permission: GrantPermission;
}

export interface LibraryManifest {
  version: typeof SIGNAL_CONTRACT_VERSION;
  kind: LibraryKind;
  vaultId: string | null;
  revision: number;
  entries: LibraryEntry[];
  ciphertext: string;
  nonce: string;
  wrap: Packet | null;
  signature: string;
}

export interface StoredLibraryFile {
  id: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
}

function fileAad(id: string): Uint8Array {
  return concat(utf8("sealed/signal/file/"), utf8(id));
}

export function recoveryCounts(opts: RecoveryCounts): RecoveryCounts {
  return { ...opts };
}

export function canRelease(
  counts: RecoveryCounts,
): { ok: true } | { ok: false; reason: "insufficient-shards" | "insufficient-quorum" | "missing-owner" } {
  if (counts.storageHave < counts.storageNeed) return { ok: false, reason: "insufficient-shards" };
  return canAuthorize(counts);
}

/** Opening a local library needs the approval count and, for Circle, the owner. Storage is a separate recovery count. */
export function canAuthorize(
  counts: RecoveryCounts,
): { ok: true } | { ok: false; reason: "insufficient-quorum" | "missing-owner" } {
  if (counts.ownerRequired && !counts.ownerPresent) return { ok: false, reason: "missing-owner" };
  if (counts.approvalsHave < counts.approvalsNeed) return { ok: false, reason: "insufficient-quorum" };
  return { ok: true };
}

export async function createPersonalLibrary(
  owner: Device,
  files: readonly { path: string; mediaType: string; bytes: Uint8Array }[],
): Promise<{ library: LibraryManifest; files: StoredLibraryFile[] }> {
  validateDevice(owner);
  if (files.length > LIBRARY_MAX_FILES) throw new Error("too many files");
  const key = randomBytes(32);
  const stored: StoredLibraryFile[] = [];
  const entries: LibraryEntry[] = [];
  for (const file of files) {
    if (file.bytes.length > LIBRARY_FILE_MAX) throw new Error("file too large");
    const id = encode(randomBytes(16));
    const nonce = randomBytes(12);
    stored.push({ id, nonce, ciphertext: aesGcmSealSync(key, nonce, file.bytes, fileAad(id)) });
    entries.push({
      id,
      path: file.path,
      folder: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "",
      size: file.bytes.length,
      mediaType: file.mediaType,
      digest: encode(sha256(file.bytes)),
      permission: "read",
    });
  }
  const wrap = seal(owner, owner.public, LIB, key);
  key.fill(0);
  const body = {
    version: SIGNAL_CONTRACT_VERSION,
    kind: "personal" as const,
    vaultId: null,
    revision: 1,
    entries,
    ciphertext: encode(utf8(JSON.stringify(stored.map((s) => ({ id: s.id, nonce: encode(s.nonce), bytes: encode(s.ciphertext) }))))),
    nonce: encode(randomBytes(12)),
    wrap,
  };
  return { library: { ...body, signature: sign(owner, LIB, body) }, files: stored };
}

export function searchLibrary(library: LibraryManifest, query: string): LibraryEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return library.entries;
  return library.entries.filter((e) => e.path.toLowerCase().includes(q) || e.folder.toLowerCase().includes(q));
}

export async function createSharedLibrary(
  owner: Device,
  holders: PublicDevice[],
  threshold: number,
  files: readonly { path: string; mediaType: string; bytes: Uint8Array }[],
  options: { circle?: boolean; emergency?: PublicDevice } = {},
): Promise<{ vault: Vault; libraryKey: Uint8Array; files: { id: string; ciphertext: Uint8Array }[] }> {
  const circle = Boolean(options.circle);
  if (circle && threshold < 3) throw new Error("Circle libraries require a threshold of at least 3");
  if (!circle && threshold < 2) throw new Error("Data libraries require a threshold of at least 2");
  const key = randomBytes(32);
  const encoded = utf8(JSON.stringify(files.map((f) => ({ path: f.path, mediaType: f.mediaType, bytes: encode(f.bytes) }))));
  const vault = await createVault(owner, holders, threshold, encoded, options);
  const stored = files.map((file) => {
    const id = encode(randomBytes(16));
    const nonce = randomBytes(12);
    return { id, ciphertext: concat(nonce, aesGcmSealSync(key, nonce, file.bytes, fileAad(id))) };
  });
  return { vault, libraryKey: key, files: stored };
}

export function openPersonalFile(
  owner: Device,
  library: LibraryManifest,
  file: StoredLibraryFile,
): Uint8Array {
  if (library.kind !== "personal" || !library.wrap) throw new Error("not a personal library");
  const { signature, ...body } = library;
  if (!verify(owner.public, LIB, body, signature)) throw new Error("library signature");
  const key = open(owner, owner.public, LIB, library.wrap);
  try {
    return aesGcmOpenSync(key, file.nonce, file.ciphertext, fileAad(file.id));
  } finally {
    key.fill(0);
  }
}

export function parseOpenedLibrary(bytes: Uint8Array): { path: string; mediaType: string; bytes: Uint8Array }[] {
  const parsed = JSON.parse(fromUtf8(bytes)) as { path: string; mediaType: string; bytes: string }[];
  return parsed.map((f) => ({ path: f.path, mediaType: f.mediaType, bytes: decode(f.bytes) }));
}
