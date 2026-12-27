/** Remote pairing transports existing pairing codes, pinned to the invitation and the active chain keys.
 * Accepting consumes the link. Only two signed confirmations of the same transcript can create contacts.
 */
import { ctEqual, fromB64url, toB64url } from "../bytes";
import type { SigningKey } from "../crypto/keys";
import { signObject, verifyObject } from "../crypto/sig";
import { activeDevices, type ChainState } from "../identity/sigchain";
import type { RelayClient } from "../protocol/client";
import { parseCode } from "../protocol/codes";
import { createBoundPairingOffer, pairingCheckCode, verifyScannedPairingCode } from "../protocol/pairing";
import type { PairingExchange, RemoteOffer } from "../protocol/signal-api";
import type { InvitationRecord } from "./contracts";
import { verifyInvitation } from "./invitation";

function offerBody(record: InvitationRecord, code: string, sender?: RemoteOffer) {
  return ["sealed/signal/pair/1", record.id, record.signature, sender?.signature ?? null, code];
}

export async function signPairingOffer(
  record: InvitationRecord,
  origin: string,
  chain: ChainState,
  signer: SigningKey,
  label: string,
  hybridDeviceId: string,
  sender?: RemoteOffer,
): Promise<RemoteOffer> {
  const { code } = await createBoundPairingOffer(origin, chain, label, hybridDeviceId, signer);
  const signature = await signObject(signer, "contact", offerBody(record, code, sender));
  return { version: 1, code, signer: toB64url(signer.publicKey), signature: toB64url(signature) };
}

export function checkPairingOffer(record: InvitationRecord, offer: RemoteOffer, sender?: RemoteOffer) {
  const code = parseCode(offer.code);
  if (offer.version !== 1 || code.kind !== "pair" || !code.hybridDeviceId || (!sender && code.hybridDeviceId !== record.from)
      || !code.label.trim() || code.label.length > 40 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(code.label)
      || !verifyObject(fromB64url(offer.signer), "contact", offerBody(record, offer.code, sender), fromB64url(offer.signature))) {
    throw new Error("Invalid signed pairing offer");
  }
  return code;
}

type Role = "sender" | "recipient";

function confirmationBody(exchange: PairingExchange, role: Role) {
  if (!exchange.sender || !exchange.recipient) throw new Error("Both pairing offers are required");
  return ["sealed/signal/pair/confirm/1", exchange.record.id, role, exchange.sender.signature, exchange.recipient.signature];
}

export async function signPairingConfirmation(exchange: PairingExchange, role: Role, signing: SigningKey) {
  if (exchange[role]?.signer !== toB64url(signing.publicKey)) throw new Error("Return to the device that started this invitation.");
  return toB64url(await signObject(signing, "contact", confirmationBody(exchange, role)));
}

export function checkPairingConfirmation(exchange: PairingExchange, role: Role, signature: string) {
  const offer = exchange[role];
  if (!offer || !verifyObject(fromB64url(offer.signer), "contact", confirmationBody(exchange, role), fromB64url(signature))) {
    throw new Error("Invalid pairing confirmation");
  }
}

async function checkPeer(client: RelayClient, record: InvitationRecord, offer: RemoteOffer, sender?: RemoteOffer) {
  const code = checkPairingOffer(record, offer, sender);
  const peer = await verifyScannedPairingCode(client, code);
  if (!activeDevices(peer.chain).some((d) => toB64url(d.signingPublicKey) === offer.signer)) {
    throw new Error("The pairing device is no longer active.");
  }
  return peer;
}

export async function reviewInvitation(client: RelayClient, id: string, exchange: PairingExchange, now = Date.now()) {
  const { record, sender, recipient, senderConfirmation, recipientConfirmation, state } = exchange;
  if (record.id !== id) throw new Error("The invitation ID changed.");
  if (!sender) throw new Error("This invitation predates remote verification. Ask for a new link.");
  // A completed exchange can be recovered after its link expires. Both confirmations remain mandatory.
  verifyInvitation(record, record.fromDevice, state === "paired" ? record.createdAt : now);
  const a = await checkPeer(client, record, sender);
  const own = client.identity;
  const isSender = !!own && ctEqual(own.fingerprint, a.chain.fingerprint);
  if (state === "pending") {
    if (recipient || senderConfirmation || recipientConfirmation) throw new Error("Invalid pending invitation");
    return { phase: "pending" as const, isSender, peer: a };
  }
  if ((state !== "accepted" && state !== "paired") || !recipient || !own) throw new Error("This invitation has already been used or closed.");
  const b = await checkPeer(client, record, recipient, sender);
  if (ctEqual(a.chain.fingerprint, b.chain.fingerprint)) throw new Error("You cannot pair with yourself.");
  const role: Role = isSender ? "sender" : "recipient";
  const me = isSender ? a : b;
  const peer = isSender ? b : a;
  if (!ctEqual(me.chain.fingerprint, own.fingerprint) || exchange[role]?.signer !== toB64url(own.signing.publicKey)) {
    throw new Error("Return to the device that started this invitation.");
  }
  if (senderConfirmation) checkPairingConfirmation(exchange, "sender", senderConfirmation);
  if (recipientConfirmation) checkPairingConfirmation(exchange, "recipient", recipientConfirmation);
  if ((state === "paired") !== !!(senderConfirmation && recipientConfirmation)) throw new Error("Incomplete pairing confirmations");
  return {
    phase: state, role, peer, isSender,
    confirmed: !!(isSender ? senderConfirmation : recipientConfirmation),
    digits: pairingCheckCode(me.nonce, me.chain, peer),
  };
}
