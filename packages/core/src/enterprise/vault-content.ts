/** Library-specific signed changes. Never hand the old decrypted payload to an editor or a UI callback. */
import { fromUtf8, utf8 } from "../bytes";
import { decode, encode, hash, random } from "./crypto";

export type LibraryChange =
  | { kind: "policy"; threshold: number }
  | { kind: "files"; additions: number; removals: number; commitment: string }
  | { kind: "retire" };

export type LibraryPatch = {
  nonce: string;
  add: { path: string; mediaType: string; bytes: string }[];
  remove: string[];
};

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("Vault: " + reason);
}

function key(path: string) {
  check(typeof path === "string" && path.length > 0 && path.length <= 1024 &&
    !/[\\:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path.split("/").every(s => s && s.length <= 180 && s === s.trim() && !s.endsWith(".")), "invalid file path");
  return path.normalize("NFC").toLowerCase();
}

function validateFiles(files: LibraryPatch["add"]) {
  check(Array.isArray(files) && files.length <= 256, "too many files");
  const paths = new Set(files.map(f => key(f.path)));
  check(paths.size === files.length, "duplicate file path");
  const folders = new Map<string, string>();
  for (const file of files) {
    check(typeof file.mediaType === "string", "invalid media type");
    const parts = file.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      const id = key(folder);
      check(!paths.has(id) && (!folders.has(id) || folders.get(id) === folder), "conflicting folder name");
      folders.set(id, folder);
    }
    const bytes = decode(file.bytes);
    try { check(bytes.length <= 16 * 1024 * 1024, "file too large"); }
    finally { bytes.fill(0); }
  }
}

export function makeLibraryPatch(files: { path: string; mediaType: string; bytes: Uint8Array }[], remove: string[]) {
  const patch: LibraryPatch = { nonce: encode(random(24)), remove: [...remove],
    add: files.map(f => ({ path: f.path, mediaType: f.mediaType, bytes: encode(f.bytes) })) };
  validateFiles(patch.add);
  check(remove.length <= 256 && new Set(remove.map(key)).size === remove.length, "duplicate or invalid removal");
  const change: LibraryChange = { kind: "files", additions: patch.add.length, removals: remove.length, commitment: hash(patch) };
  return { patch, change };
}

/** Only the original owner has the staged patch inside the device-sealed catalog. */
export function changeLibraryBytes(bytes: Uint8Array, change: LibraryChange, patch?: LibraryPatch) {
  const previous = JSON.parse(fromUtf8(bytes)) as LibraryPatch["add"];
  validateFiles(previous);
  if (change.kind === "retire") check(!previous.length, "only an empty vault can be retired");
  if (change.kind !== "files") return { bytes, empty: previous.length === 0 };
  check(patch && hash(patch) === change.commitment && patch.add.length === change.additions &&
    patch.remove.length === change.removals && decode(patch.nonce).length === 24, "staged files changed");
  const keep = previous.filter(file => !patch.remove.includes(file.path));
  check(previous.length - keep.length === patch.remove.length, "a removal path did not match the approved revision");
  const next = [...keep, ...patch.add];
  validateFiles(next);
  return { bytes: utf8(JSON.stringify(next)), empty: next.length === 0 };
}
