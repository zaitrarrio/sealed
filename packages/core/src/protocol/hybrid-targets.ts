/** Resolve private delivery keys against a verified chain, never against the
 * relay's ordering of devices. Each active chain signer may bind one device. */
import { ctEqual, toB64url } from "../bytes";
import { validatePublic, type PublicDevice } from "../enterprise/crypto";
import { activeDevices, verifyChainSnapshot, type ChainState } from "../identity/sigchain";
import { RelayError, type RelayClient } from "./client";
import { verifyHybridAssociation } from "./hybrid-association";
import type { HybridDeviceAssociation } from "./signal-api";

export interface HybridTarget {
  signingPublicKey: Uint8Array;
  device: PublicDevice;
}

export function verifyHybridTargets(
  chain: ChainState, devices: readonly HybridDeviceAssociation[], pin?: string,
): HybridTarget[] {
  const fp = toB64url(chain.fingerprint);
  const active = new Map(activeDevices(chain).map(d => [toB64url(d.signingPublicKey), d.signingPublicKey]));
  const ids = new Set<string>();
  const targets = devices.map(association => {
    const signer = active.get(association.signer);
    if (!signer || association.fp !== fp || ids.has(association.hybrid_device.id)) {
      throw new Error("Unrecognized, revoked or duplicate hybrid device. Refresh the contact before sending.");
    }
    verifyHybridAssociation(association);
    active.delete(association.signer);
    ids.add(association.hybrid_device.id);
    return { signingPublicKey: signer, device: association.hybrid_device };
  });
  if (pin && !ids.has(pin)) throw new Error("The paired device key changed or was removed. Verify the contact again.");
  return targets;
}

export async function lookupHybridTargets(
  client: Pick<RelayClient, "lookupHybridDevices">, chain: ChainState, pin?: string,
): Promise<HybridTarget[]> {
  const { devices } = await client.lookupHybridDevices(toB64url(chain.fingerprint));
  return verifyHybridTargets(chain, devices, pin);
}

export function hybridForSigner(targets: readonly HybridTarget[], signer: Uint8Array): PublicDevice {
  const target = targets.find(t => ctEqual(t.signingPublicKey, signer));
  if (!target) throw new Error("This device has not published its signed delivery key. Open the updated app on that device.");
  return target.device;
}

/** The caller verified a pinned chain before opening the file picker or
 * establishing WebRTC. Check for membership changes after a slow upload. */
export async function checkHybridMembership(client: Pick<RelayClient, "getChain">, chain: ChainState) {
  const { links } = await client.getChain(chain.fingerprint);
  const current = verifyChainSnapshot(links, chain.fingerprint, chain);
  const keys = new Set(activeDevices(current).map(d => toB64url(d.signingPublicKey)));
  const previous = activeDevices(chain);
  if (keys.size !== previous.length || previous.some(d => !keys.has(toB64url(d.signingPublicKey)))) {
    throw new Error("The active devices changed during transfer. Check the contact and try again.");
  }
}

/** Match the sender named inside the signed wrap and require that very
 * chain signing key on the envelope. Older, unassociated deliveries still
 * require the saved hybrid pin (if any) and an active manifest signer. */
export async function resolveHybridSender(
  client: Pick<RelayClient, "lookupHybridDevices" | "lookupHybridDevice">,
  chain: ChainState, senderId: string, pin?: string, expectedSigner?: string,
): Promise<{ device: PublicDevice; signingPublicKey?: Uint8Array }> {
  let targets: HybridTarget[];
  try {
    const { devices } = await client.lookupHybridDevices(toB64url(chain.fingerprint));
    targets = verifyHybridTargets(chain, devices, devices.length ? pin : undefined);
  } catch (e) {
    if (!(e instanceof RelayError && e.status === 404)) throw e;
    targets = [];
  }
  const target = targets.find(t => t.device.id === senderId);
  if (target && (!expectedSigner || expectedSigner === toB64url(target.signingPublicKey))) return target;
  if (expectedSigner || targets.length || (pin && pin !== senderId)) {
    throw new Error("The sender's device key is not active. Verify the contact again.");
  }
  // Read-only compatibility for pre-association mailbox rows or a v2 relay.
  const legacy = await client.lookupHybridDevice(toB64url(chain.fingerprint)) as { hybrid_device: PublicDevice };
  validatePublic(legacy.hybrid_device);
  if (legacy.hybrid_device.id !== senderId) throw new Error("Sender key changed. Verify the contact again.");
  return { device: legacy.hybrid_device };
}
