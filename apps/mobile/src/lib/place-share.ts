/** Places uploaded ciphertext across independent sites after a private share. */
import type { RelayClient } from "@sealed/core";
import { kvGet, kvSet } from "./storage";

const CONSENT = "signal-device-shard-consent";
const LAST = "signal-last-placement";

export async function deviceShardConsent(): Promise<boolean> {
  const stored = await kvGet<boolean>(CONSENT);
  return stored !== false;
}

export async function setDeviceShardConsent(on: boolean): Promise<void> {
  await kvSet(CONSENT, on);
}

export async function placeShare(client: RelayClient, transferId: string): Promise<void> {
  await client.placeFromTransfer(transferId, await deviceShardConsent());
  await kvSet(LAST, transferId);
}

export async function lastPlacementId(): Promise<string | null> {
  return (await kvGet<string>(LAST)) ?? null;
}
