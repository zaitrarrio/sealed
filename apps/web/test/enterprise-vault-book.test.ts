import { describe, expect, it } from "vitest";
import { newDevice } from "@sealed/core/enterprise/crypto";
import {
  createVault, requestVault, setVaultHold, voteVault, withdrawVault,
} from "@sealed/core/enterprise/vault";
import { closed, receivePacket, replaceCase, type Shelf } from "../src/enterprise/vault-book";

const owner = newDevice();
const peer = newDevice();
const requester = newDevice();
const pin = (id: string) => {
  const device = [owner, peer, requester].find((d) => d.public.id === id);
  if (!device) throw new Error("Unverified");
  return device.public;
};
const refuse = (): never => { throw new Error("Unverified"); };

async function setup() {
  const vault = await createVault(owner, [owner.public, peer.public], 2, Uint8Array.of(7));
  const request = requestVault(vault, requester, "Exercise");
  const shelf = receivePacket(receivePacket([], vault, pin), request, pin);
  return { shelf, vault, request };
}

describe("signed offline vault exchange", () => {
  it("requires an enrolled owner, requester and voting device, even for correctly signed files", async () => {
    const { vault, request, shelf } = await setup();
    const approval = voteVault(vault, request, requester.public, peer, true);
    expect(() => receivePacket([], vault, refuse)).toThrow("Unverified");
    expect(() => receivePacket([], request, pin)).toThrow(/vault/);
    const local = receivePacket([], vault, pin);
    const ownerOnly = (id: string) => id === owner.public.id ? owner.public : refuse();
    expect(() => receivePacket(local, request, ownerOnly)).toThrow("Unverified");
    expect(() => receivePacket(local, approval, pin)).toThrow(/request/);
    expect(() => receivePacket(shelf, approval, (id) => id === peer.public.id ? refuse() : pin(id))).toThrow("Unverified");
    expect(() => receivePacket(shelf, { ...approval, approved: false }, pin)).toThrow();
  });

  it("keeps denials, withdrawals and completed releases closed after reimport", async () => {
    const { vault, request, shelf } = await setup();
    const approval = voteVault(vault, request, requester.public, peer, true);
    const voted = receivePacket(shelf, approval, pin);
    expect(() => receivePacket(voted, approval, pin)).toThrow(/already/);
    const volume = shelf[0]!;
    for (const terminal of [
      receivePacket(shelf, voteVault(vault, request, requester.public, owner, false), pin),
      receivePacket(shelf, withdrawVault(vault, request, requester), pin),
      replaceCase(shelf, volume, { ...volume.cases[0]!, completed: true }),
    ]) {
      const restored: Shelf = JSON.parse(JSON.stringify(terminal));
      const reopened = receivePacket(restored, vault, pin);
      expect(closed(reopened[0]!.cases[0]!)).toBe(true);
      expect(() => receivePacket(reopened, request, pin)).toThrow(/already/);
      expect(() => receivePacket(reopened, approval, pin)).toThrow(/closed/);
    }
  });

  it("replaces an old revision and rejects stale files, votes and requests", async () => {
    const { vault, request, shelf } = await setup();
    const held = setVaultHold(vault, owner, true);
    const updated = receivePacket(shelf, held, pin);
    expect(updated[0]?.vault.hold).toBe(true);
    expect(updated[0]?.cases).toHaveLength(0);
    const approval = voteVault(vault, request, requester.public, peer, true);
    expect(() => receivePacket(updated, vault, pin)).toThrow();
    expect(() => receivePacket(updated, request, pin)).toThrow();
    expect(() => receivePacket(updated, approval, pin)).toThrow();
  });
});
