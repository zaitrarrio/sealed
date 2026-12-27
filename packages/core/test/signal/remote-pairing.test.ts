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
  const { state, link } = await createIdentity({ signing, protection: "software", agreementPublicKey: agreement.publicKey, label: name });
  return { signing, agreement, state, link };
}

function memoryStore() {
  const local = new Map<string, unknown>();
  return {
    local,
    read: async <T>(k: string) => local.get(k) as T | undefined,
    write: async <T>(k: string, v: T) => { local.set(k, v); },
    remove: async (k: string) => { local.delete(k); },
    compareAndSet: async <T>(k: string, accepts: (prior: T | undefined) => boolean, next: T) => {
      if (!accepts(local.get(k) as T | undefined)) return false;
      local.set(k, next);
      return true;
    },
  };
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

  it("publishes one proof when two tabs confirm, then consumes it only after a successful save", async () => {
    const a = await identity("Jordan");
    const b = await identity("Riley");
    const { record } = createInvitation(device);
    const sender = await signPairingOffer(record, origin, a.state, a.signing, "Jordan", device.public.id);
    const recipient = await signPairingOffer(record, origin, b.state, b.signing, "Riley", createHybridDevice().public.id, sender);
    const exchange: PairingExchange = { sender, recipient, record, state: "accepted", senderConfirmation: null, recipientConfirmation: null };
    const client = new RelayClient({ baseUrl: origin, identity: { fingerprint: a.state.fingerprint, signing: a.signing } });
    vi.spyOn(client, "getChain").mockImplementation(async (fp) => {
      const identity = toB64url(fp) === toB64url(a.state.fingerprint) ? a : b;
      return { links: [identity.link], headSeq: identity.state.seq };
    });
    vi.spyOn(client, "getInvitation").mockResolvedValue(exchange);
    const proofs: string[] = [];
    vi.spyOn(client, "actOnInvitation").mockImplementation(async (_id, action) => {
      if (action.action !== "confirm") throw new Error("Unexpected action");
      proofs.push(action.confirmation);
      if (proofs.length > 1) throw new Error("Duplicate confirmation");
      return { ok: true as const };
    });
    const store = memoryStore();
    let attempts = 0;
    let wins = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const remember = vi.fn(async () => {});
    const tab = () => new PairingWorkspace({
      ...store, client, origin, origins: [origin], label: "Jordan", key: a.agreement,
      refresh: async () => a.state, device: async () => device, verify: async () => {}, remember,
      async compareAndSet(key, accepts, next) {
        if (++attempts === 2) release();
        await ready;
        const won = await store.compareAndSet(key, accepts, next);
        if (won) ++wins;
        return won;
      },
    });
    const view = await tab().load(record.id);
    const results = await Promise.allSettled([tab().act(view, "confirm"), tab().act(view, "confirm")]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(wins).toBe(1);
    expect(proofs).toHaveLength(2);
    expect(proofs[0]).toBe(proofs[1]);
    expect(remember).not.toHaveBeenCalled();
    exchange.senderConfirmation = proofs[0]!;
    exchange.recipientConfirmation = await signPairingConfirmation(exchange, "recipient", b.signing);
    exchange.state = "paired";
    remember.mockRejectedValueOnce(new Error("Blocked contact"));
    await expect(tab().load(record.id)).rejects.toThrow("Blocked contact");
    await tab().load(record.id);
    await tab().load(record.id);
    expect(remember).toHaveBeenCalledTimes(2);
    expect(store.local.size).toBe(0);
  });

  it("keeps other actionable notices when one paired contact cannot be recovered", async () => {
    const a = await identity("Jordan");
    const client = new RelayClient({ baseUrl: origin, identity: { fingerprint: a.state.fingerprint, signing: a.signing } });
    const broken = toB64url(randomBytes(16));
    const fresh = toB64url(randomBytes(16));
    const store = memoryStore();
    await store.write("pairing.confirmation.v1." + broken, "pending-save");
    vi.spyOn(client, "pairingFeed").mockResolvedValue({ items: [
      { id: broken, state: "paired", sender: false, confirmed: true, expiresAt: now },
      { id: fresh, state: "accepted", sender: true, confirmed: false, expiresAt: now },
    ] });
    vi.spyOn(client, "getInvitation").mockRejectedValue(new Error("Cannot verify this chain"));
    const app = new PairingWorkspace({
      ...store, client, origin, origins: [origin], label: "Jordan", key: a.agreement,
      refresh: async () => a.state, device: async () => device, verify: async () => {}, remember: async () => {},
    });
    expect(await app.inbox()).toMatchObject([
      { id: broken, title: "Review pairing", actionable: true },
      { id: fresh, title: "Compare pairing digits", actionable: true },
    ]);
    expect(store.local.size).toBe(1);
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
      const store = memoryStore();
      const { local } = store;
      const key = new SoftwareAgreementKey();
      const workspace = () => new PairingWorkspace({
        client: new RelayClient({ baseUrl: origin }), origin, origins: [origin], label: "Riley", key,
        refresh: async () => { throw new Error("setup must not create an identity"); },
        device: async () => device,
        remember: async () => { throw new Error("setup must not save contacts"); },
        verify: async () => { throw new Error("setup must not confirm"); },
        ...store,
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
