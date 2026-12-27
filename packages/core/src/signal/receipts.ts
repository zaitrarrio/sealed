/**
 * Signed receipt helpers. Delivery, opening and export are distinct events.
 * Exported copies cannot be recalled.
 */
import { appendAudit, checkpoint, exportReceipt, verifyReceipt, type AuditEntry, type Receipt } from "../enterprise/audit";
import type { Device, PublicDevice } from "../enterprise/crypto";
import type { ReceiptKind, SignalReceiptRef } from "./contracts";
import { SIGNAL_CONTRACT_VERSION, SIGNAL_PRIVATE_POLICY } from "./limits";

export function recordReceipt(
  device: Device,
  log: readonly AuditEntry[],
  kind: ReceiptKind,
  request: string,
): { log: AuditEntry[]; checkpoint: string; ref: SignalReceiptRef } {
  const action = kind === "delivery" ? "receive" : kind === "open" ? "open" : kind === "export" ? "export" : kind === "deny" ? "deny" : "review";
  const next = appendAudit(device, log, {
    action,
    reason: kind === "deny" || kind === "expire" ? (kind === "deny" ? "denied" : "expired") : "ok",
    request,
    build: "signal-1",
    policy: SIGNAL_PRIVATE_POLICY,
  });
  const head = checkpoint(next);
  return {
    log: next,
    checkpoint: head,
    ref: { version: SIGNAL_CONTRACT_VERSION, kind, request, checkpoint: head },
  };
}

export function verifySignalReceipt(device: PublicDevice, receipt: Receipt, trustedCheckpoint: string): boolean {
  return verifyReceipt(device, receipt, trustedCheckpoint);
}

export function exportSignalReceipt(log: readonly AuditEntry[]): Receipt {
  return exportReceipt(log);
}

export function exportCannotRecall(): string {
  return "Opening a file can be verified. An exported copy cannot be recalled.";
}
