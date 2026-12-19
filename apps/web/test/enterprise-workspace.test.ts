import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { encode, newDevice } from "@sealed/core/enterprise/crypto";
import { checkpoint, exportReceipt, verifyReceipt } from "@sealed/core/enterprise/audit";
import { active, card, checkCard, enroll, exists, policy, unlock, write, type Profile } from "../src/enterprise/workspace";
import { inspect, prepare, receive } from "../src/enterprise/delivery";

const now = Date.now();
const profile = (): Profile => ({ device: newDevice(), contacts: [], vaults: [], trials: [], log: [], used: [] });
const alice = profile(), bob = profile(), chris = profile();
alice.contacts = enroll(alice, card(bob.device, now), "Bob", now);
bob.contacts = enroll(bob, card(alice.device, now), "Alice", now);
chris.contacts = enroll(chris, card(alice.device, now), "Alice", now);

describe("enterprise workspace", () => {
  it("checks key ownership, clock, proof age, duplicate cards and permanent local key revocation", () => {
    const proof = card(alice.device, now);
    expect(() => checkCard(proof, now - 1)).toThrow();
    expect(() => checkCard(proof, now + 900000)).toThrow();
    expect(() => checkCard({ ...proof, device: bob.device.public }, now)).toThrow();
    expect(() => enroll(alice, proof, "Alice", now)).toThrow();
    expect(() => enroll(bob, proof, "Alice", now)).toThrow();
    expect(active(bob, now + 30 * 86400000)).toEqual([bob.device.public]);
    const revoked = { ...bob, contacts: bob.contacts.map(c => ({ ...c, revoked: true })) };
    expect(() => enroll(revoked, card(alice.device, now + 1), "Alice", now + 1)).toThrow();
    expect(() => prepare(revoked, alice.device.public.id, Uint8Array.of(1), now)).toThrow();
  });

  it("rejects a misdirected, modified, replayed or expired package before release", () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const item = prepare(alice, bob.device.public.id, bytes, now);
    expect(receive(bob, item, now)).toEqual(bytes);
    expect(() => receive(chris, item, now)).toThrow();
    expect(() => receive(bob, { ...item, expires: item.expires - 1 }, now)).toThrow();
    expect(() => receive({ ...bob, used: [item.id] }, item, now)).toThrow();
    expect(() => inspect(bob, item, item.expires)).toThrow();
    expect(() => inspect(bob, item, now - 1)).toThrow();
    expect(() => prepare(alice, bob.device.public.id, new Uint8Array(0), now)).toThrow();
    expect(() => receive({ ...bob, contacts: [] }, item, now)).toThrow();
  });

  it("seals local keys and event history, requires a passphrase and refuses stale writes", async () => {
    expect(await exists()).toBe(false);
    const secret = "local test passphrase";
    const first = await unlock(secret, true);
    expect(first.key.extractable).toBe(false);
    expect(await exists()).toBe(true);
    const second = await write(first, first.profile, "deny", "fixture", "denied");
    await expect(write(first, first.profile, "send", "stale")).rejects.toThrow(/Storage changed/);
    await expect(unlock(secret, true)).rejects.toThrow();
    await expect(unlock("different passphrase", false)).rejects.toThrow();
    const reopened = await unlock(secret, false);
    const { log, device } = reopened.profile;
    expect(device.public).toEqual(second.profile.device.public);
    expect(log.map(l => l.event.action)).toEqual(["enroll", "deny", "unlock"]);
    expect(verifyReceipt(device.public, exportReceipt(log), checkpoint(log))).toBe(true);
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open("sealed-" + policy, 1);
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction("profile", "readwrite");
    const store = tx.objectStore("profile");
    const raw = await new Promise<{data: ArrayBuffer}>(resolve => {
      const req = store.get("local");
      req.onsuccess = () => resolve(req.result);
    });
    expect(Object.keys(raw).sort()).toEqual(["data", "nonce", "salt", "version"]);
    expect(new TextDecoder().decode(raw.data)).not.toContain(device.secret.signing);
    expect(encode(new Uint8Array(raw.data))).not.toContain(device.secret.kem);
    new Uint8Array(raw.data).fill(0, 0, 16);
    store.put(raw, "local");
    db.close();
    await expect(unlock(secret, false)).rejects.toThrow();
  });
});
