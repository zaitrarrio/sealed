/** Opt-in assisted optical pacing. Air-gap never calls the relay. */
import { encodeAssistedControl, fromB64url, toB64url, type AssistedMessage } from "@sealed/core";
import { kvGet } from "./storage";
import { session } from "./session";

export async function assistedOpticalEnabled(): Promise<boolean> {
  return (await kvGet<boolean>("signal-assisted-optical")) === true;
}

export function assistStreamId(nonce: Uint8Array): string {
  return toB64url(nonce);
}

export async function postAssistedPace(streamId: string, message: AssistedMessage): Promise<void> {
  const snap = session.getSnapshot();
  if (!(await assistedOpticalEnabled()) || !snap.active) return;
  const bytes = encodeAssistedControl(message, true, false);
  await snap.client.putAssistControl(streamId, toB64url(bytes));
}

export async function readAssistedPace(streamId: string): Promise<AssistedMessage | null> {
  const snap = session.getSnapshot();
  if (!(await assistedOpticalEnabled()) || !snap.active) return null;
  const row = (await snap.client.getAssistControl(streamId)) as { control?: string };
  if (!row.control) return null;
  return JSON.parse(new TextDecoder().decode(fromB64url(row.control))) as AssistedMessage;
}
