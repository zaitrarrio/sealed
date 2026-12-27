/** Small, verified deliveries only. Reuse the library cipher and signed manifest.
 * The encrypted index carries the original names and media types, never a plaintext preview. */
import { createPersonalLibrary, fromUtf8, openPersonalFile, utf8, type PersonalLibrary } from "@sealed/core";
import { recordReceived } from "./activity";
import { buf } from "./bytes";
import { loadOrCreateHybridDevice } from "./hybrid-store";
import { kvDelete, kvGet, kvSet } from "./idb";
import { requireStandardClient } from "./managed";
import type { ReceivedFile } from "./received";
import { session } from "./session";

function location(id: string) {
  requireStandardClient();
  const s = session.getSnapshot();
  if (!s.keys || (s.profile.fingerprint && !s.active)) throw new Error("Device unavailable.");
  return "signal-received-v1:" + (s.profile.fingerprint ?? "local") + ":" + id;
}

export async function persistDelivery(id: string, files: ReceivedFile[], peer?: string, unread = false) {
  const key = location(id);
  let cached = false;
  try {
    if (files.length < 100 && files.reduce((total, f) => total + f.size, 0) <= 8 * 1024 * 1024) {
      const device = await loadOrCreateHybridDevice();
      const index = files.map(({ path, mediaType }) => ({ path, mediaType }));
      const parts = [{ path: "index", mediaType: "application/json", bytes: utf8(JSON.stringify({ key, index })) }];
      for (const f of files) parts.push({ path: String(parts.length), mediaType: "application/octet-stream", bytes: new Uint8Array(await (await f.blob()).arrayBuffer()) });
      const encrypted = await createPersonalLibrary(device, parts);
      if (key !== location(id)) throw new Error("Device changed.");
      await kvSet(key, encrypted);
      cached = true;
    }
  } finally {
    if (key === location(id)) await recordReceived(id, peer, unread, cached ? [id] : undefined);
  }
  return cached;
}

export async function reopenDelivery(id: string): Promise<ReceivedFile[]> {
  const key = location(id);
  const data = await kvGet<PersonalLibrary>(key);
  if (!data?.files.length) throw new Error("No local copy. Ask the sender to share again.");
  const owner = await loadOrCreateHybridDevice();
  const read = (n: number) => {
    const file = data.files[n];
    if (!file || file.id !== data.library.entries[n]?.id || key !== location(id)) throw new Error("File index changed.");
    return openPersonalFile(owner, data.library, file);
  };
  const meta = JSON.parse(fromUtf8(read(0))) as { key: string; index: { path: string; mediaType: string }[] };
  if (meta.key !== key || meta.index.length !== data.files.length - 1) throw new Error("Wrong delivery.");
  return meta.index.map((entry, i) => ({ ...entry, size: data.library.entries[i + 1]!.size,
    blob: async () => new Blob([buf(read(i + 1))], { type: entry.mediaType }) }));
}

export function removeLocalCopy(id: string) {
  return kvDelete(location(id));
}
