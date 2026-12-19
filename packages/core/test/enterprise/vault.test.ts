import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newDevice, type Device } from "../../src/enterprise/crypto";
import {
  createVault, openVault, renewVault, requestVault, rotateVault, setVaultHold,
  verifyRequest, verifyVault, verifyVote, verifyWithdrawal, voteVault, withdrawVault,
  type Vault, type VaultRequest,
} from "../../src/enterprise/vault";

const owner = newDevice();
const a = newDevice();
const b = newDevice();
const c = newDevice();
const officer = newDevice();
const recipient = newDevice();
const group = [owner, a, b, c, officer].map(d => d.public);
const bytes = new TextEncoder().encode("restricted file 429");
const options = { circle: true, emergency: officer.public };
const start = 1_900_000_000_000;
let now = start;

function transfer<T>(packet: T): T {
  return JSON.parse(JSON.stringify(packet)) as T;
}

function approvals(v: Vault, r: VaultRequest, ...devices: Device[]) {
  return devices.map(d => transfer(voteVault(transfer(v), transfer(r), r.requester, d, true)));
}

beforeEach(() => {
  now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("Data Vault distributed release", () => {
  it("requires three of five independent keys and binds exported decisions to one requester and purpose", async () => {
    const v = transfer(await createVault(owner, group, 3, bytes));
    verifyVault(v, owner.public);
    expect(() => verifyVault(v, a.public)).toThrow();
    expect(() => verifyVault({ ...v, threshold: 2 }, owner.public)).toThrow();
    expect(() => verifyVault({ ...v, ciphertext: "replaced" }, owner.public)).toThrow();
    expect(() => requestVault(v, recipient, "   ")).toThrow();
    const r = transfer(requestVault(v, recipient, "Study 429"));
    expect(() => verifyRequest(v, r, b.public)).toThrow();
    expect(() => verifyRequest(v, { ...r, purpose: "Publish" }, recipient.public)).toThrow();
    expect(() => voteVault(v, r, recipient.public, recipient, true)).toThrow();
    const votes = approvals(v, r, a, b, c);
    verifyVote(v, r, votes[0]!);
    expect(() => verifyVote(v, r, { ...votes[0]!, voter: b.public.id })).toThrow();
    const files = JSON.stringify([v, r, votes]);
    expect(files).not.toContain("restricted file 429");
    expect(files).not.toContain(owner.secret.kem);
    expect(files).not.toContain(a.secret.signing);
    await expect(openVault(v, r, recipient, votes.slice(0, 2))).rejects.toThrow(/quorum/);
    await expect(openVault(v, r, recipient, [votes[0]!, votes[1]!, votes[0]!])).rejects.toThrow(/duplicate/);
    await expect(openVault(v, r, b, votes)).rejects.toThrow();
    const other = requestVault(v, recipient, r.purpose);
    await expect(openVault(v, other, recipient, votes)).rejects.toThrow();
    await expect(openVault(v, r, recipient, votes.reverse())).resolves.toEqual(bytes);
    now = r.expiresAt;
    await expect(openVault(v, r, recipient, votes)).rejects.toThrow(/expired/);
    expect(() => voteVault(v, r, recipient.public, officer, true)).toThrow(/expired/);
  }, 30_000);

  it("checks membership, rejection and authenticated cancellation", async () => {
    await expect(createVault(owner, [a.public, a.public, owner.public], 2, bytes)).rejects.toThrow(/distinct/);
    await expect(createVault(owner, group, 1, bytes)).rejects.toThrow();
    await expect(createVault(owner, group, 2, bytes, options)).rejects.toThrow();
    await expect(createVault(owner, group, 3, bytes, { emergency: owner.public })).rejects.toThrow();
    const v = await createVault(owner, group, 3, bytes);
    const r = requestVault(v, recipient, "Review");
    const votes = approvals(v, r, owner, a, b);
    const denial = transfer(voteVault(v, r, recipient.public, c, false));
    verifyVote(v, r, denial);
    expect(denial.release).toBeNull();
    await expect(openVault(v, r, recipient, [...votes, denial])).rejects.toThrow(/denied/);
    expect(() => withdrawVault(v, r, owner)).toThrow();
    const withdrawal = transfer(withdrawVault(v, r, recipient));
    verifyWithdrawal(v, r, withdrawal);
    expect(() => verifyWithdrawal(v, r, { ...withdrawal, at: now - 1 })).toThrow();
    await expect(openVault(v, r, recipient, votes, [withdrawal])).rejects.toThrow(/withdrawn/);
    expect(() => requestVault(v, owner, "Renew", "renew")).toThrow();
    expect(() => requestVault(v, owner, "Recover", "recover")).toThrow();
  }, 30_000);

  it("requires agreement on the replacement roster, rekeys, and rejects old votes or custodians", async () => {
    const v = await createVault(owner, group, 3, bytes, options);
    const holders = [owner.public, a.public, b.public, recipient.public];
    expect(() => requestVault(v, owner, "Move", "rotate", { holders, emergency: officer.public })).toThrow();
    const r = requestVault(v, owner, "Move", "rotate", { holders, emergency: recipient.public });
    const votes = approvals(v, r, owner, a, b);
    await expect(rotateVault(v, r, owner, votes, group)).rejects.toThrow();
    await expect(openVault(v, r, owner, votes)).rejects.toThrow();
    const next = transfer(await rotateVault(v, r, owner, votes, holders));
    verifyVault(next, owner.public, v);
    verifyVault(next, owner.public, next);
    expect(next.epoch).not.toBe(v.epoch);
    expect(next.ciphertext).not.toBe(v.ciphertext);
    expect(next.leaseUntil).toBe(v.leaseUntil);
    expect(next.emergency?.id).toBe(recipient.public.id);
    expect(() => verifyVault(v, owner.public, next)).toThrow(/stale/);
    expect(() => verifyVault(setVaultHold(v, owner, true), owner.public, next)).toThrow(/fork/);
    expect(() => verifyRequest(next, r, owner.public)).toThrow();
    const read = requestVault(next, c, "Review");
    expect(() => voteVault(next, read, c.public, officer, true)).toThrow();
    await expect(openVault(next, read, c, votes)).rejects.toThrow();
    await expect(openVault(next, read, c, approvals(next, read, owner, recipient, a))).resolves.toEqual(bytes);
  }, 30_000);
});

describe("Circle Vault leases and retention", () => {
  it("requires the owner, expires across an outage, and preserves held ciphertext until explicit renewal", async () => {
    const v = await createVault(owner, group, 3, bytes, options);
    expect(() => setVaultHold(v, a, true)).toThrow();
    const held = transfer(setVaultHold(v, owner, true));
    verifyVault(held, owner.public, v);
    expect(held.ciphertext).toBe(v.ciphertext);
    expect(() => verifyVault(held, owner.public, v, now + 1)).toThrow(/clock/);
    expect(() => requestVault(held, recipient, "Extend", "renew")).toThrow();
    now = held.leaseUntil! - 1;
    const read = requestVault(held, recipient, "Review");
    const votes = approvals(held, read, a, b, c);
    await expect(openVault(held, read, recipient, votes)).rejects.toThrow(/owner/);
    const ownerVote = voteVault(held, read, recipient.public, owner, true);
    await expect(openVault(held, read, recipient, [...votes, ownerVote])).resolves.toEqual(bytes);
    now++;
    await expect(openVault(held, read, recipient, [...votes, ownerVote])).rejects.toThrow(/lease/);
    expect(() => voteVault(held, read, recipient.public, officer, true)).toThrow(/lease/);
    now += 7 * 86_400_000;
    const restored = transfer(held);
    verifyVault(restored, owner.public);
    expect(restored.hold).toBe(true);
    expect(() => requestVault(restored, owner, "Read")).toThrow(/lease/);
    const renew = requestVault(restored, owner, "Restart", "renew");
    const fresh = approvals(restored, renew, owner, a, b);
    await expect(openVault(restored, renew, owner, fresh)).rejects.toThrow();
    await expect(renewVault(restored, renew, owner, votes)).rejects.toThrow();
    const extended = await renewVault(restored, renew, owner, fresh);
    verifyVault(extended, owner.public, restored);
    expect(extended.hold).toBe(true);
    expect(extended.leaseUntil).toBe(now + 4 * 3_600_000);
    expect(extended.epoch).not.toBe(restored.epoch);
    const after = requestVault(extended, recipient, "Resume work");
    await expect(openVault(extended, after, recipient, approvals(extended, after, owner, a, b))).resolves.toEqual(bytes);
    expect(setVaultHold(extended, owner, false).hold).toBe(false);
  }, 30_000);

  it("requires a separate emergency officer, leaves the expired lease closed, and ends recovery in five minutes", async () => {
    const v = setVaultHold(await createVault(owner, group, 3, bytes, options), owner, true);
    now = v.leaseUntil!;
    expect(() => requestVault(v, a, "Emergency", "recover")).toThrow(/owner/);
    const r = requestVault(v, owner, "Incident 23", "recover");
    const votes = approvals(v, r, owner, a, b);
    await expect(openVault(v, r, owner, votes)).rejects.toThrow(/officer/);
    votes.push(voteVault(v, r, owner.public, officer, true));
    await expect(openVault(v, r, owner, votes)).resolves.toEqual(bytes);
    expect(() => requestVault(v, owner, "Ordinary access")).toThrow(/lease/);
    expect(v.hold).toBe(true);
    now += 5 * 60_000;
    await expect(openVault(v, r, owner, votes)).rejects.toThrow(/expired/);
    now = start - 1;
    expect(() => verifyVault(v, owner.public)).toThrow(/clock/);
  }, 30_000);
});
