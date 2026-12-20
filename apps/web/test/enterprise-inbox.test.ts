import { describe, expect, it } from "vitest";
import { appendAudit } from "@sealed/core/enterprise/audit";
import { newDevice } from "@sealed/core/enterprise/crypto";
import { createVault, requestVault, setVaultHold, voteVault, withdrawVault } from "@sealed/core/enterprise/vault";
import { custodyTasks, pendingTasks, receiptTasks } from "../src/enterprise/inbox-tasks";
import { receivePacket, type Shelf } from "../src/enterprise/vault-book";
import { card, type Profile } from "../src/enterprise/workspace";

const owner = newDevice();
const peers = [newDevice(), newDevice(), newDevice()];
const devices = [owner, ...peers];
const pin = (id: string) => devices.find(d => d.public.id === id)!.public;
const roster = devices.map(d => d.public);
const contacts = peers.map((d, i) => ({ name: "Device " + i, card: card(d), until: Date.now() + 86_400_000, revoked: false }));
const profile = (vaults: Shelf): Profile => ({ device: owner, contacts, used: [], vaults, trials: [], log: [] });
const label = () => "Test device";

describe("local enterprise inbox", () => {
  it("counts only permitted actions and uses the signed request's owner requirement", async () => {
    const vault = await createVault(owner, roster, 3, Uint8Array.of(4), { circle: true });
    const request = requestVault(vault, owner, "Review together");
    const initial = receivePacket(receivePacket([], vault, pin), request, pin);
    expect(pendingTasks(profile(initial))).toBe(1);
    const quorum = peers.reduce((s, d) => receivePacket(s, voteVault(vault, request, owner.public, d, true), pin), initial);
    const missing = custodyTasks(profile(quorum), label, Date.now())[0]!;
    expect(missing.kind === "request" && missing.progress.missingOwner).toBe(true);
    expect(missing.status).toBe("Your decision needed");
    const signed = receivePacket(quorum, voteVault(vault, request, owner.public, owner, true), pin);
    expect(custodyTasks(profile(signed), label, Date.now())[0]?.status).toBe("Ready to review");
    const revoked = { ...profile(signed), contacts: contacts.map(c => ({ ...c, revoked: true })) };
    expect(pendingTasks(revoked)).toBe(0);
    expect(custodyTasks(revoked, label, Date.now())[0]?.status).toBe("Recheck devices");
    expect(custodyTasks(profile(signed), label, request.expiresAt)[0]?.status).toBe("Expired");
    const revised = receivePacket(signed, setVaultHold(vault, owner, true), pin);
    expect(custodyTasks(profile(revised), label, Date.now())).toEqual([]);
  });

  it("keeps denials and withdrawals out of the pending count and never requests a Data renewal", async () => {
    const vault = await createVault(owner, roster, 2, Uint8Array.of(4));
    const request = requestVault(vault, peers[0]!, "Review together");
    const initial = receivePacket(receivePacket([], vault, pin), request, pin);
    const denied = receivePacket(initial, voteVault(vault, request, peers[0]!.public, peers[1]!, false), pin);
    const withdrawn = receivePacket(initial, withdrawVault(vault, request, peers[0]!), pin);
    for (const closed of [denied, withdrawn]) {
      expect(pendingTasks(profile(closed))).toBe(0);
      const rows = custodyTasks(profile(closed), label, Date.now() + 5 * 3600_000);
      expect(rows.map(r => r.kind)).toEqual(["request"]);
    }
  });

  it("shows a renewal reminder to the Circle owner only near expiry and after expiry", async () => {
    const vault = await createVault(owner, roster, 3, Uint8Array.of(6), { circle: true });
    const local = profile(receivePacket([], vault, pin));
    expect(pendingTasks(local)).toBe(0);
    const end = vault.leaseUntil!;
    expect(custodyTasks(local, label, end - 20 * 60_000)[0]?.status).toBe("Lease ending");
    expect(custodyTasks(local, label, end)[0]?.status).toBe("Lease expired");
    expect(custodyTasks({ ...local, device: peers[0]! }, label, end)).toHaveLength(0);
  });

  it("references the correct signed log sequence without duplicating sensitive state", () => {
    let log = appendAudit(owner, [], { action: "unlock", build: "dev", policy: "test", reason: "ok", request: owner.public.id });
    log = appendAudit(owner, log, { action: "deny", build: "dev", policy: "test", reason: "invalid", request: owner.public.id });
    const receipts = receiptTasks(log);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ kind: "receipt", event: { sequence: 2 }, tone: "blocked", needsAction: false });
    expect(JSON.stringify(receipts)).not.toContain(owner.public.id);
    expect(log[0]?.event.sequence).toBe(1);
  });
});
