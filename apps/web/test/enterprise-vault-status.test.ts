import { describe, it, expect } from "vitest";
import type { Vault } from "@sealed/core/enterprise/vault";
import type { Case } from "../src/enterprise/vault-book";
import { vaultStatus, timeLeft } from "../src/enterprise/vault-status";
import { readerText, readerDeadline } from "../src/enterprise/reader-text";

const v = { id: "vault", threshold: 3, circle: true, owner: { id: "owner" }, emergency: { id: "officer" },
  leaseUntil: 150, updatedAt: 50 } as Vault;
const entry = (action: Case["request"]["action"], ...ids: string[]) => ({
  request: { vaultId: "vault", action, createdAt: 80, expiresAt: 200 },
  votes: ids.map(voter => ({ approved: true, voter })), withdrawals: [],
});

describe("current vault selection", () => {
  it("keeps progress incomplete until each required role signs", () => {
    const pending = vaultStatus(v, entry("open", "a", "b", "c"), 100);
    expect(pending).toMatchObject({ ready: false, missingOwner: true, remaining: 1 });
    expect(pending.progress).toBeLessThan(1);
    expect(vaultStatus(v, entry("open", "owner", "a", "a"), 100).ready).toBe(false);
    expect(vaultStatus(v, entry("recover", "owner", "a", "b"), 100).missingOfficer).toBe(true);
    expect(vaultStatus(v, entry("recover", "owner", "officer", "b"), 160).ready).toBe(true);
    expect(vaultStatus({ ...v, circle: false, leaseUntil: null }, entry("open", "a", "b", "c"), 160).ready).toBe(true);
  });
  it("separates preservation, clocks and terminal states", () => {
    const a = entry("open", "owner", "a", "b");
    expect(vaultStatus({ ...v, hold: true }, a, 100).ready).toBe(true);
    expect(vaultStatus(v, a, 150).stopped).toBe("Expired");
    expect(vaultStatus(v, entry("renew", "owner", "a", "b"), 150).ready).toBe(true);
    expect(vaultStatus(v, entry("renew", "owner", "a", "b"), 200).ready).toBe(false);
    expect(vaultStatus(v, { ...a, completed: true }, 100).ready).toBe(false);
    expect(vaultStatus({ ...v, id: "other" }, a, 100).ready).toBe(false);
    expect(vaultStatus({ ...v, updatedAt: 90 }, a, 100).ready).toBe(false);
    a.votes[0]!.approved = false;
    expect(vaultStatus(v, a, 100).stopped).toBe("Denied");
    expect(timeLeft(14_400_100, 100)).toBe("4h 0m left");
    expect(timeLeft(150, 150)).toBe("Expired");
  });
});

describe("plain text reader", () => {
  it("accepts bounded UTF-8 and rejects binary, invalid, misleading or oversized input", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(readerText(encode("Olá\n世界"))).toEqual("Olá\n世界");
    for (const b of [new Uint8Array(), Uint8Array.of(255), encode("a\0b"), encode("word\u202e"), new Uint8Array(262145)]) {
      expect(() => readerText(b)).toThrow("UTF-8");
    }
  });
  it("ends viewing at the earliest deadline", () => {
    expect(readerDeadline(100, 500)).toBe(500);
    expect(readerDeadline(100, 500000)).toBe(300100);
    expect(() => readerDeadline(100, 100)).toThrow("ended");
  });
});
