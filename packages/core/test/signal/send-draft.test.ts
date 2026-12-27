import { describe, expect, it, vi } from "vitest";
import { claimCode } from "../../src/protocol/codes";
import { SendDraft, checkedSelection, manualPickup, pickupLink, prepareSelection, selectVaultFile, type LocalFile } from "../../src/signal/send-draft";
import { TransferSessionStore } from "../../src/signal/transfer-store";
import type { ShareSession } from "../../src/protocol/direct";

const file = { path: "item.txt", size: 3 };
const source = (files: LocalFile[]) => files.map(f => ({ ...f, mediaType: "text/plain", data: Uint8Array.of(10, 20, 30) }));
const vaultFile = { name: file.path, size: 3, id: "one", vaultName: "Personal" };
const contact = { id: "peer", displayName: "Recipient" };

function model() {
  const actions = {
    listContacts: async () => [contact],
    listSendFiles: async () => [vaultFile],
    readSendFile: vi.fn(async () => Uint8Array.of(1, 2, 3)),
    toEnvelopeInputs: source,
    paired: vi.fn(async () => ({ route: "stored" as const })),
    direct: vi.fn(async () => undefined),
  };
  return { actions, draft: new SendDraft<LocalFile>(actions) };
}

describe("Signal file-first send", () => {
  it("disambiguates names without overwriting explicit suffixes or differently normalized names", () => {
    const paths = ["dir/f.txt", "dir/f.txt", "dir/f (2).txt", "dir/.env", "dir/.env", "é", "e\u0301"];
    expect(checkedSelection(paths.map(path => ({path, size: 1}))).map(f => f.path))
      .toEqual(["dir/f.txt", "dir/f (3).txt", "dir/f (2).txt", "dir/.env", "dir/.env (2)", "é", "é (2)"]);
    expect(() => checkedSelection([{path: "../file", size: 0}])).toThrow();
    expect(() => checkedSelection([{path: "huge", size: 50 * 1024 ** 3}])).toThrow(/50 GiB/);
    expect(() => checkedSelection(Array(10_001).fill(file))).toThrow(/10000/);
  });

  it("keeps the entire claim credential separate from safety digits and rejects non-file links", () => {
    const origin = "https://sealed.test";
    const link = claimCode(origin, new Uint8Array(16), new Uint8Array(16).fill(2));
    const code = manualPickup(link);
    expect(pickupLink(code, origin, [origin])).toBe(link);
    expect(pickupLink(link, origin, [origin])).toBe(link);
    for (const invalid of ["123 456", code.slice(1), code.slice(0, -1) + "B", link.replace(origin, "https://other.test"), link.replace("/c/", "/i/")]) {
      expect(() => pickupLink(invalid, origin, [origin])).toThrow();
    }
  });

  it("checks authorization and file identity at selection, encryption, fallback and release", async () => {
    let content = [1, 2, 3];
    const read = vi.fn(async () => Uint8Array.from(content));
    const selected = await selectVaultFile(vaultFile, read);
    const batch = prepareSelection([selected], source, read);
    for (let n = 0; n < 2; ++n) {
      const bytes: number[] = [];
      for await (const data of batch.inputs()[0]!.data as AsyncIterable<Uint8Array>) bytes.push(...data);
      expect(bytes).toEqual(content);
    }
    await batch.checkRelease();
    expect(read).toHaveBeenCalledTimes(4);
    content = [3, 2, 1];
    await expect(batch.checkRelease()).rejects.toThrow(/changed/);
    read.mockRejectedValueOnce(new Error("revoked"));
    await expect(batch.checkRelease()).rejects.toThrow("revoked");
  });

  it.each(["qr", "message"] as const)("preserves %s across edit, back and retry and submits once", async method => {
    const { actions, draft } = model();
    draft.add([file]);
    expect(draft.snapshot().step).toBe("recipient");
    draft.choose(method);
    draft.edit();
    await draft.openVault();
    draft.toggle(vaultFile.id);
    await draft.addVault();
    draft.proceed();
    expect(draft.snapshot()).toMatchObject({step: "review", method});
    expect(draft.snapshot().files.map(f => f.path)).toEqual(["item.txt", "item (2).txt"]);
    const display = vi.fn();
    actions.direct.mockRejectedValueOnce(new Error("offline"));
    await draft.submit(display);
    expect(draft.snapshot()).toMatchObject({step: "review", method, error: "offline"});
    expect(display).not.toHaveBeenCalled();
    const started = draft.submit(display);
    await draft.submit(display);
    await started;
    expect(actions.direct).toHaveBeenCalledTimes(2);
    expect(actions.direct).toHaveBeenCalledWith(method, expect.anything(), expect.any(AbortController));
    expect(display).toHaveBeenCalledOnce();
    expect(actions.paired).not.toHaveBeenCalled();
  });

  it("keeps refused contacts blocked and maps explicit Live preference to auto without Direct", async () => {
    const { actions, draft } = model();
    const display = vi.fn();
    await draft.loadContacts(contact.id);
    draft.add([file]);
    expect(draft.snapshot()).toMatchObject({step: "review", delivery: "inbox", contact});
    draft.changeRecipient();
    draft.choose({...contact, blocked: {reason: "fork"}});
    await draft.submit(display);
    expect(actions.paired).not.toHaveBeenCalled();
    draft.changeRecipient();
    draft.choose(contact);
    draft.setDelivery("auto");
    await draft.submit(display);
    expect(actions.paired).toHaveBeenCalledWith("peer", expect.any(Function), expect.objectContaining({delivery: "auto"}));
    expect(draft.snapshot()).toMatchObject({step: "sent", files: []});
    expect(actions.direct).not.toHaveBeenCalled();
    expect(display).not.toHaveBeenCalled();
  });

  it("keeps a cancellation retry handle and changes QR/message presentation on the same transfer", async () => {
    const store = new TransferSessionStore();
    const abort = new AbortController();
    const cancel = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("disconnected"));
    const session = { transferId: "one", cancel } as unknown as ShareSession;
    store.adopt(session, abort, "owner", "message");
    store.update(abort, { presentation: "qr" });
    expect(store.current?.session).toBe(session);
    expect(cancel).not.toHaveBeenCalled();
    await expect(store.cancel()).rejects.toThrow(/disconnected/);
    expect(abort.signal.aborted).toBe(true);
    expect(store.current?.session).toBe(session);
    await store.cancel();
    expect(store.current).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

it("keeps pending prekey openers through mailbox TTL, drops consumed keys and retries concurrent writes", async () => {
  const { createHybridDevice, generateHybridPrekey } = await import("../../src/signal/hybrid-device");
  const { replenishHybridPrekeys } = await import("../../src/signal/prekey-pool");
  const device = createHybridDevice();
  const old = generateHybridPrekey(device, 1, Date.now() - 31 * 86_400_000);
  const pending = generateHybridPrekey(device, 1, Date.now() - 2000);
  const consumed = generateHybridPrekey(device);
  let entries = [old, pending, consumed];
  let first = true;
  const live = await replenishHybridPrekeys(device, {
    read: async () => entries,
    commit: async (matches, next) => {
      if (first) { first = false; entries = [...entries, generateHybridPrekey(device)]; }
      if (!matches(entries)) return false;
      entries = next;
      return true;
    },
  }, consumed.public.id);
  expect(entries).toHaveLength(6);
  expect(entries.includes(pending)).toBe(true);
  expect(entries.includes(consumed) || entries.includes(old)).toBe(false);
  expect(live).toHaveLength(5);
  expect(live.every(key => key.expires > Date.now())).toBe(true);
});
