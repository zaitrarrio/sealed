import { HARDWARE_PROTECTIONS, P256, randomBytes, toB64url, utf8 } from "@sealed/core";
import { requireStandardClient } from "./managed";
import { session } from "./session";

export async function verifyOperation(action: string): Promise<void> {
  requireStandardClient();
  const { keys, active, client, profile } = session.getSnapshot();
  if (!active || !keys) throw new Error("This operation needs an active device.");
  if (!keys.hardware || !HARDWARE_PROTECTIONS.includes(keys.signing.protection)) {
    throw new Error("Verification requires a hardware-protected signing key. Use the installed Sealed app on a supported phone.");
  }
  const challenge = utf8(JSON.stringify(["sealed/local/1", toB64url(randomBytes(32)), profile.fingerprint, action]));
  const signature = await keys.signing.signWith(challenge, "fresh", "Confirm this action in Sealed");
  const current = session.getSnapshot();
  if (!P256.verify(signature, challenge, keys.signing.publicKey) || !current.active || current.client !== client) {
    throw new Error("Device verification failed. Start again.");
  }
}
