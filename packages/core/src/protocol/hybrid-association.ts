import { toB64url } from "../bytes";
import type { SigningKey } from "../crypto/keys";
import { signObject, verifyObject } from "../crypto/sig";
import { decode, validatePublic, type PublicDevice } from "../enterprise/crypto";
import { HybridDeviceAssociation } from "./signal-api";

function binding(fp: string, signer: string, device: PublicDevice) {
  validatePublic(device);
  if (decode(fp).length !== 32) throw new Error("Invalid identity fingerprint");
  return ["sealed/signal/hybrid-association/1", fp, signer, device.id];
}

export async function signHybridAssociation(fp: string, signing: SigningKey, device: PublicDevice): Promise<HybridDeviceAssociation> {
  const signer = toB64url(signing.publicKey);
  const signature = await signObject(signing, "contact", binding(fp, signer, device));
  return { fp, signer, hybrid_device: device, signature: toB64url(signature) };
}

/** Callers must separately check the expected fingerprint and active signer in the verified identity chain. */
export function verifyHybridAssociation(association: HybridDeviceAssociation): void {
  const { fp, signer, hybrid_device, signature } = HybridDeviceAssociation.parse(association);
  if (!verifyObject(decode(signer), "contact", binding(fp, signer, hybrid_device), decode(signature))) {
    throw new Error("Invalid hybrid device association");
  }
}
