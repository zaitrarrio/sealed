import { toB64url } from "../bytes";

/** Called only after verification. A failed replay write must leave the mailbox
 * intact. Once that write succeeds, a lost DELETE response is recoverable. */
export async function commitHybridDownload(
  id: string,
  record: ((id: string) => void | Promise<void>) | undefined,
  acknowledge: (id: string) => Promise<unknown>,
): Promise<void> {
  if (!record) {
    await acknowledge(id);
    return;
  }
  await record(id);
  try {
    await acknowledge(id);
  } catch {
    // Do not discard verified bytes. The next mailbox refresh retries cleanup.
  }
}

/** Only retry an authenticated DELETE for a previously committed download
 * still listed by the relay. Never offer a second open of that package. */
export function retryHybridAcknowledgements(
  items: readonly { transfer_id: string }[],
  handled: readonly string[],
  acknowledge: (id: string) => Promise<unknown>,
): Set<string> {
  const committed = new Set(handled);
  const skipped = new Set<string>();
  for (const { transfer_id: id } of items) {
    if (!committed.has(id) || skipped.has(id)) continue;
    skipped.add(id);
    void acknowledge(id).catch(() => undefined);
  }
  return skipped;
}

/** Transport session IDs are ephemeral. A completed Live delivery uses the
 * verified manifest ID in history, active cards, archive and file storage. */
export function liveDeliveryId(transfer: {
  id: string; status: string; manifest: { transferId: Uint8Array } | null;
}): string {
  return transfer.status === "done" && transfer.manifest
    ? toB64url(transfer.manifest.transferId) : transfer.id;
}

type Sink = { discard(): Promise<void> };

/** Native completion already persisted encrypted files. UI dismissal must
 * never delete those files out from under their history entry. */
export function releaseNativeSink(sink: Sink | undefined, complete: boolean) {
  if (sink && !complete) void sink.discard().catch(() => undefined);
}

/** A browser staging sink has two owners, the receive/cache job and the UI.
 * OPFS bytes can only be removed after both have finished using the sink. */
export function stagedReceive(sink: Sink) {
  let detached = false;
  let finished = false;
  let released = false;
  function release() {
    if (detached && finished && !released) {
      released = true;
      void sink.discard().catch(() => undefined);
    }
  }
  return {
    get attached() { return !detached; },
    assertAttached() { if (detached) throw new Error("Receive cancelled."); },
    detach() { detached = true; release(); },
    finish() { finished = true; release(); },
  };
}
