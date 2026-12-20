import { describe, expect, it } from "vitest";
import { appendAudit, checkpoint, exportReceipt } from "@sealed/core/enterprise/audit";
import { newDevice } from "@sealed/core/enterprise/crypto";
import {
  evidenceDigest, gates, requiredEvidence, signGate, type Authorities, type Scope,
} from "@sealed/core/enterprise/readiness";
import { assess, checkReceipt, decisions, groups, reviewPacket } from "../src/enterprise/review-packet";

const scope: Scope = {
  build: "qa", policy: "eval", boundary: "site-one", sites: "lab",
  dataClass: "synthetic", configuration: "c1", support: "s1", exceptions: "none",
  monitoring: "m1", ordering: "o1", reviewBy: 5000,
};
const keys: Authorities = {};
const bytes = (id: string, name: string) => new TextEncoder().encode("synthetic sample " + id + name);
const votes = gates.map(({ id, role }) => {
  const key = newDevice();
  keys[role] = key.public;
  return signGate(key, id, scope, evidenceDigest(id, bytes), 4000, 1000);
});
const files = gates.flatMap(({ id }) => requiredEvidence[id].map(name => ({
  size: bytes(id, name).length, webkitRelativePath: "evidence/" + id + "/" + name,
  arrayBuffer: async () => bytes(id, name).buffer,
})));
const device = newDevice();
const log = appendAudit(device, [], {
  action: "deny", reason: "denied", request: "hiddenRequest", build: scope.build, policy: scope.policy,
});
const head = checkpoint(log);

describe("V3 review packet", () => {
  it("maps five questions to all ten independent decisions and never carries a stale approval forward", async () => {
    expect(groups.flatMap(g => [...g.ids])).toEqual(gates.map(g => g.id));
    const result = await assess(scope.build, scope.policy, scope, keys, votes, files, 2000);
    expect(decisions(result, 2000).every(c => c.until === 4000 && !c.issue)).toBe(true);
    expect(decisions(result, 4000).every(c => c.issue === "Expired")).toBe(true);
    expect(decisions(result, 1999).every(c => c.issue)).toBe(true);
    expect(decisions().some(c => !c.issue)).toBe(false);
    expect(() => reviewPacket(device, log, scope.build, "other", result)).toThrow();
    const packet = reviewPacket(device, log, scope.build, scope.policy, result, 3000);
    expect(packet.manifest.pilot).toBe("on hold");
    expect(checkReceipt(device.public, packet, head)?.packet).toBe(true);
    for (const secret of [head, "hiddenRequest", "synthetic sample", keys.sponsor!.signing, device.secret.signing]) {
      expect(JSON.stringify(packet)).not.toContain(secret);
    }
    packet.manifest.policy = "other";
    expect(checkReceipt(device.public, packet, head)).toBeNull();
  });

  it("requires separately trusted inputs for the signed packet and original receipt", () => {
    const packet = reviewPacket(device, log, scope.build, scope.policy);
    for (const file of [packet, exportReceipt(log)]) {
      expect(checkReceipt(device.public, file, head)?.entries).toEqual(log);
      expect(checkReceipt(keys.builder!, file, head)).toBeNull();
      expect(checkReceipt(device.public, file, "")).toBeNull();
    }
    packet.receipt.entries[0]!.event.reason = "ok";
    expect(checkReceipt(device.public, packet, head)).toBeNull();
    expect(checkReceipt(device.public, { ...packet, checkpoint: head }, head)).toBeNull();
  });

  it("distinguishes missing decisions, missing evidence and expired checks", async () => {
    const missing = await assess(scope.build, scope.policy, scope, keys, votes.slice(0, 9), files.slice(1), 2000);
    const issues = decisions(missing, 2000).filter(c => c.issue);
    expect(issues).toEqual([{ id: "release", issue: "Missing or changed evidence" },
      { id: "authorization", issue: "Missing decision" }]);
    const late = await assess(scope.build, scope.policy, scope, keys, votes, files, 4000);
    expect(decisions(late, 4100).every(c => c.issue === "Expired decision")).toBe(true);
    const altered = [{ ...files[0]!, arrayBuffer: async () => new Uint8Array([0]).buffer }, ...files.slice(1)];
    const changed = await assess(scope.build, scope.policy, scope, keys, votes, altered, 2000);
    expect(changed.checks[0]!.issue).toMatch(/changed/);
  });

  it("blocks cross-site use, duplicate, empty, oversized and expired records", async () => {
    await expect(assess("other", scope.policy, scope, keys, votes, files, 2000)).rejects.toThrow(/scope/);
    await expect(assess(scope.build, scope.policy, scope, keys, votes, files, 5000)).rejects.toThrow(/current/);
    const file = files[0]!;
    for (const wrong of [[], [file, file], [{ ...file, size: 0 }], [{ ...file, size: 17 * 1024 ** 2 }]]) {
      await expect(assess(scope.build, scope.policy, scope, keys, votes, wrong, 2000)).rejects.toThrow();
    }
  });
});
