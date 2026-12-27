import { randomBytes, sha256, toB64url, utf8 } from "@sealed/core";
import { requireStandardClient } from "./managed";
import { session } from "./session";
import { userVerification, webauthnSupported } from "./webauthn";

/** Verify an operation locally. Direct release still requires its own relay-checked assertion. */
export async function verifyOperation(action: string): Promise<void> {
  requireStandardClient();
  const { client, active, profile } = session.getSnapshot();
  if (!active) throw new Error("This operation needs an active device.");
  if (!webauthnSupported() || !profile.passkeyRegistered) throw new Error("Add a passkey in Settings on this browser first.");
  // Salt the commitment so low-entropy local names cannot be inferred from the challenge.
  const commitment = "local:" + toB64url(sha256(utf8(JSON.stringify([toB64url(randomBytes(32)), profile.fingerprint, action]))));
  const assertion = await userVerification(client, commitment);
  await client.webauthnVerifyLocal(commitment, assertion);
  const current = session.getSnapshot();
  if (!current.active || current.client !== client) throw new Error("Device changed. Start again.");
}
