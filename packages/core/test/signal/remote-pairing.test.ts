import { describe, expect, it, vi } from "vitest";
import {
  INVITATION_TTL_MS, PairingWorkspace, RelayClient, SoftwareAgreementKey, SoftwareSigningKey, checkPairingConfirmation,
  checkPairingOffer, createHybridDevice, createIdentity, createInvitation, invitationLink, parseInvitationLink, randomBytes,
  signPairingConfirmation, signPairingOffer, toB64url, verifyInvitation, type PairingExchange,
} from "../../src/index";

const origin = "https://sealed.example";
const now = 1_810_000_000_000;
const device = createHybridDevice();

async function identity(name: string) {
  const signing = new SoftwareSigningKey();
  const agreement = new SoftwareAgreementKey();
  const { state } = await createIdentity({ signing, protection: "software", agreementPublicKey: agreement.publicKey, label: name });
  return { signing, agreement, state };
}

describe("remote pairing", () => {
  it("binds offers to one invitation and both confirmations to the same ordered transcript", async () => {
    const a = await identity("Jordan");
    const b = await identity("Riley");
    const { record } = createInvitation(device, { now });
    const sender = await signPairingOffer(record, origin, a.state, a.signing, "Jordan", device.public.id);
    const recipient = await signPairingOffer(record, origin, b.state, b.signing, "Riley", createHybridDevice().public.id, sender);
    expect(checkPairingOffer(record, sender).fingerprint).toEqual(a.state.fingerprint);
    expect(checkPairingOffer(record, recipient, sender).fingerprint).toEqual(b.state.fingerprint);
    expect(() => checkPairingOffer(record, recipient)).toThrow();
    expect(() => checkPairingOffer(createInvitation(device, { now }).record, sender)).toThrow();
    const value: PairingExchange = { sender, recipient, record, state: "accepted", senderConfirmation: null, recipientConfirmation: null };
    const sig = await signPairingConfirmation(value, "sender", a.signing);
    expect(() => checkPairingConfirmation(value, "sender", sig)).not.toThrow();
    expect(() => checkPairingConfirmation(value, "recipient", sig)).toThrow();
    expect(() => checkPairingConfirmation({ ...value, recipient: sender }, "sender", sig)).toThrow();
    await expect(signPairingConfirmation(value, "sender", b.signing)).rejects.toThrow();
  });

  it("fails closed on expiry, modified metadata, unexpected hosts and noncanonical link material", () => {
    const { record, secret } = createInvitation(device, { now });
    verifyInvitation(record, record.fromDevice, now);
    expect(() => verifyInvitation(record, record.fromDevice, record.expiresAt)).toThrow(/expired/);
    expect(() => verifyInvitation({ ...record, note: "new" }, record.fromDevice, now)).toThrow();
    const link = invitationLink(origin, record.id, secret);
    expect(parseInvitationLink(link, [origin])).toEqual({ origin, id: record.id, secret });
    for (const bad of [link + "=", link.replace("#", "?secret="), link.replace("https:", "http:"), link.replace("sealed.", "other.")]) {
      expect(() => parseInvitationLink(bad, [origin])).toThrow();
    }
  });

  it("keeps pending references protected across relaunch and clears them after cancellation or expiry", async () => {
    vi.useFakeTimers({ now });
    try {
      const { record, secret } = createInvitation(device);
      const link = invitationLink(origin, record.id, secret);
      const local = new Map<string, unknown>();
      const key = new SoftwareAgreementKey();
      const workspace = () => new PairingWorkspace({
        client: new RelayClient({ baseUrl: origin }), origin, origins: [origin], label: "Riley", key,
        refresh: async () => { throw new Error("setup must not create an identity"); },
        device: async () => device,
        remember: async () => { throw new Error("setup must not save contacts"); },
        verify: async () => { throw new Error("setup must not confirm"); },
        read: async <T>(k: string) => local.get(k) as T | undefined,
        write: async (k, v) => { local.set(k, v); },
        remove: async (k) => { local.delete(k); },
      });
      await expect(workspace().capture(link, toB64url(randomBytes(16)))).rejects.toThrow(/different/);
      expect(local.size).toBe(0);
      await workspace().capture(link);
      expect(JSON.stringify([...local.values()])).not.toContain(secret);
      expect(await workspace().resume()).toBe(record.id);
      await workspace().forget(record.id);
      expect(local.size).toBe(0);
      await workspace().capture(link);
      vi.advanceTimersByTime(INVITATION_TTL_MS);
      expect(await workspace().resume()).toBeUndefined();
      expect(local.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
