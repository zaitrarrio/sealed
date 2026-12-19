/** Only signed packets belong in the encrypted workspace. Never serialize an opened file or device secret. */
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import {
  verifyRequest, verifyVault, verifyVote, verifyWithdrawal,
  type Vault, type VaultRequest, type VaultVote, type VaultWithdrawal,
} from "@sealed/core/enterprise/vault";

export type VaultPacket = Vault | VaultRequest | VaultVote | VaultWithdrawal;
export type Case = { request: VaultRequest; votes: VaultVote[]; withdrawals: VaultWithdrawal[]; completed?: boolean };
export type Volume = { vault: Vault; cases: Case[] };
export type Shelf = Volume[];
export type Pinned = (id: string) => PublicDevice;

export function replaceVolume(shelf: Shelf, volume: Volume): Shelf {
  return [volume, ...shelf.filter((s) => s.vault.id !== volume.vault.id)];
}

export function replaceCase(shelf: Shelf, volume: Volume, entry: Case): Shelf {
  return replaceVolume(shelf, {
    ...volume,
    cases: [entry, ...volume.cases.filter((x) => x.request.id !== entry.request.id)],
  });
}

export function closed(entry: Case) {
  return entry.completed || entry.withdrawals.length > 0 || entry.votes.some((v) => !v.approved);
}

export function receivePacket(shelf: Shelf, packet: VaultPacket, pin: Pinned): Shelf {
  if (packet?.type === "sealed-vault") {
    const current = shelf.find((s) => s.vault.id === packet.id);
    verifyVault(packet, pin(packet.owner.id), current?.vault);
    // Identical vault downloads must never erase prior denials, withdrawals or completed requests.
    return replaceVolume(shelf, current?.vault.revision === packet.revision ? current : { vault: packet, cases: [] });
  }
  if (!packet || !["sealed-request", "sealed-vote", "sealed-withdrawal"].includes(packet.type)) {
    throw new Error("Choose a vault, request, decision or withdrawal packet.");
  }
  const volume = shelf.find((s) => s.vault.id === packet.vaultId);
  if (!volume) throw new Error("Import the signed vault from its owner first.");
  const v = volume.vault;
  verifyVault(v, pin(v.owner.id));
  const id = packet.type === "sealed-request" ? packet.id : packet.requestId;
  const old = volume.cases.find((entry) => entry.request.id === id);
  if (packet.type === "sealed-request") {
    verifyRequest(v, packet, pin(packet.requester.id));
    if (old) throw new Error("That request is already here. Choose it in the request list.");
    // Retain all live terminal decisions against replay. An expired request cannot become current again.
    const remaining = volume.cases.filter((e) => e.request.expiresAt > Date.now());
    if (remaining.length >= 64) throw new Error("Too many live requests. Wait for a request to expire.");
    return replaceCase(shelf, { vault: v, cases: remaining }, { request: packet, votes: [], withdrawals: [] });
  }
  if (!old) throw new Error("Import the corresponding request first.");
  if (closed(old)) throw new Error("This request is closed. Ask for a new one.");
  verifyRequest(v, old.request, pin(old.request.requester.id));
  if (packet.type === "sealed-withdrawal") {
    verifyWithdrawal(v, old.request, packet);
    return replaceCase(shelf, volume, { ...old, withdrawals: [packet] });
  }
  pin(packet.voter);
  verifyVote(v, old.request, packet);
  if (old.votes.some((x) => x.voter === packet.voter)) throw new Error("This device has already voted.");
  return replaceCase(shelf, volume, { ...old, votes: [...old.votes, packet] });
}
