import { describe, expect, it } from "vitest";
import { newDevice } from "../../src/enterprise/crypto";
import { appendAudit, checkpoint, exportReceipt, verifyReceipt, type AuditInput } from "../../src/enterprise/audit";

const signer = newDevice();
const input: AuditInput = {
  request: "synthetic-opaque-id", build: "build-41", policy: "managed.v2", action: "request", reason: "ok",
};
const first = appendAudit(signer, [], input, 1000);
const second = appendAudit(signer, first, { ...input, action: "approve" }, 1001);
const log = appendAudit(signer, second, { ...input, action: "open" }, 1001);
const head = checkpoint(log);

describe("enterprise receipts", () => {
  it("verifies on a separate workstation with just a pinned public key and checkpoint", () => {
    const packet = JSON.parse(JSON.stringify(exportReceipt(log)));
    expect(verifyReceipt(JSON.parse(JSON.stringify(signer.public)), packet, head)).toBe(true);
    expect(first.length).toBe(1);
    expect(log[2]!.event.request).toBe(log[0]!.event.request);
    expect(log[2]!.event.previous).toBe(checkpoint(second));
  });

  it("excludes request values, document content, keys, labels and unexpected fields", () => {
    const local = { ...input, label: "Recipient Alice", payload: "case-content", device: signer };
    const s = JSON.stringify(exportReceipt(appendAudit(signer, [], local)));
    for (const secret of [input.request, local.label, local.payload, signer.public.id, signer.secret.signing, signer.public.kem]) {
      expect(s.includes(secret)).toBe(false);
    }
    const packet = exportReceipt(log);
    Object.assign(packet.entries[0]!.event, { file: "private" });
    expect(verifyReceipt(signer.public, packet, head)).toBe(false);
    expect(() => exportReceipt(packet.entries)).toThrow();
    expect(() => appendAudit(signer, [], { ...input, build: "https://example.invalid/?key=123" })).toThrow();
  });

  it("rejects missing, duplicated, reordered and changed decisions", () => {
    for (const entries of [log.slice(1), [log[0]!, log[2]!], [log[1]!, log[0]!, log[2]!], [...log, log[2]!]]) {
      expect(verifyReceipt(signer.public, { version: 1, entries }, head)).toBe(false);
    }
    const packet = exportReceipt(log);
    packet.entries[1]!.event.reason = "denied";
    expect(verifyReceipt(signer.public, packet, head)).toBe(false);
    expect(log[1]!.event.reason).toBe("ok");
  });

  it("rejects a truncated tail even when that prefix was once valid", () => {
    expect(verifyReceipt(signer.public, exportReceipt(second), head)).toBe(false);
    expect(verifyReceipt(signer.public, exportReceipt(second), checkpoint(second))).toBe(true);
    expect(verifyReceipt(signer.public, exportReceipt(log), "")).toBe(false);
    expect(verifyReceipt(newDevice().public, exportReceipt(log), head)).toBe(false);
    expect(verifyReceipt(signer.public, { ...exportReceipt(log), checkpoint: head }, head)).toBe(false);
    expect(verifyReceipt(signer.public, null, head)).toBe(false);
  });

  it("refuses clock rollback, signer substitution and broken heads on append", () => {
    expect(() => appendAudit(signer, log, input, 999)).toThrow();
    expect(() => appendAudit(newDevice(), log, input)).toThrow();
    const broken = exportReceipt(log).entries;
    broken[2]!.event.policy = "unknown";
    expect(() => appendAudit(signer, broken, input)).toThrow();
    expect(() => checkpoint([])).toThrow();
    expect(() => exportReceipt([])).toThrow();
  });
});
