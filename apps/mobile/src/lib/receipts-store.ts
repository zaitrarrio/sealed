/** Local signed receipts for delivery, opening and export. */
import { exportSignalReceipt, recordReceipt, type SignalReceiptRef } from "@sealed/core";
import type { AuditEntry } from "@sealed/core/enterprise/audit";
import { loadOrCreateHybridDevice } from "./hybrid-store";
import { kvGet, kvSet } from "./storage";

const LOG = "signal-receipt-log";
const PIN = "signal-receipt-checkpoint";

export async function appendReceipt(kind: "delivery" | "open" | "export", request: string): Promise<SignalReceiptRef> {
  const device = await loadOrCreateHybridDevice();
  const log = (await kvGet<AuditEntry[]>(LOG)) ?? [];
  const recorded = recordReceipt(device, log, kind, request);
  await kvSet(LOG, recorded.log);
  if (!(await kvGet<string>(PIN))) await kvSet(PIN, recorded.checkpoint);
  return recorded.ref;
}

export async function localReceiptPacket() {
  const log = (await kvGet<AuditEntry[]>(LOG)) ?? [];
  const checkpoint = (await kvGet<string>(PIN)) ?? "";
  return {
    receipt: log.length ? exportSignalReceipt(log) : null,
    checkpoint,
    device: (await loadOrCreateHybridDevice()).public,
  };
}
