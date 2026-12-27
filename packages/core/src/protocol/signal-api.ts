/** Signal v2 relay contract. Classical v1 wraps stay at 1 KiB; hybrid wraps use this budget. */
import { z } from "zod";
import { HYBRID_PREKEY_BUNDLE_BYTES, HYBRID_WRAP_JSON_BYTES } from "../signal/limits";

const b64 = z.string().regex(/^[A-Za-z0-9_-]*$/, "base64url");

export const SignalPaths = {
  vaultEvents: () => "/v2/vault-events",
  vaultRecipient: (fp: string) => `/v2/vault-events/${fp}`,
  directory: (address: string) => `/v2/directory/${encodeURIComponent(address)}`,
  myDirectory: () => `/v2/directory`,
  invitations: () => `/v2/invitations`,
  invitation: (id: string) => `/v2/invitations/${id}`,
  pairingFeed: () => `/v2/invitations/feed`,
  invitationInbox: () => `/v2/invitations/inbox`,
  hybridPrekeys: (fp: string) => `/v2/identities/${fp}/prekeys`,
  hybridClaimPrekeys: (fp: string) => `/v2/identities/${fp}/prekeys/claim`,
  hybridMailbox: (fp: string) => `/v2/mailbox/${fp}`,
  myHybridMailbox: () => `/v2/mailbox`,
  myHybridMailboxItem: (transferId: string) => `/v2/mailbox/${transferId}`,
  placements: () => `/v2/placements`,
  placement: (id: string) => `/v2/placements/${id}`,
  shard: (id: string, slot: number) => `/v2/placements/${id}/shards/${slot}`,
  shardAck: (id: string, slot: number) => `/v2/placements/${id}/shards/${slot}/ack`,
  identityDevices: (fp: string) => `/v2/identities/${fp}/devices`,
  identityDevice: (fp: string) => `/v2/identities/${fp}/device`,
  claimHybrid: (transferId: string, claimId: string) => `/v2/transfers/${transferId}/claims/${claimId}/hybrid`,
  hybridApprove: (transferId: string, claimId: string) => `/v2/transfers/${transferId}/claims/${claimId}/approve`,
  hybridClaimWrap: (transferId: string, claimId: string) => `/v2/transfers/${transferId}/claims/${claimId}/wrap`,
  senderHybrid: (transferId: string) => `/v2/transfers/${transferId}/sender-hybrid`,
  repairPlacement: (id: string) => `/v2/placements/${id}/repair`,
  placeFromTransfer: (id: string) => `/v2/placements/from-transfer/${id}`,
  assist: (id: string) => `/v2/assist/${id}`,
} as const;

export const SignalLimits = {
  maxHybridWrapBytes: HYBRID_WRAP_JSON_BYTES,
  maxHybridPrekeyBytes: HYBRID_PREKEY_BUNDLE_BYTES,
  maxInvitationNote: 180,
  maxShardBytes: 64 * 1024 * 1024,
} as const;

export const RegisterDirectoryRequest = z.object({
  address: z.string().min(3).max(33),
  discoverable: z.boolean(),
  hybrid_device: z.unknown(),
});

/** The chain device signs the canonical hybrid public ID, which commits to all three keys. */
export const HybridDeviceAssociation = z.object({
  fp: b64.length(43),
  signer: b64.length(87),
  hybrid_device: z.object({
    version: z.literal(2), id: b64.length(64), agreement: b64.length(87), kem: b64.length(2091), signing: b64.length(3456),
  }).strict(),
  signature: b64.length(86),
}).strict();
export type HybridDeviceAssociation = z.infer<typeof HybridDeviceAssociation>;
export const HybridDeviceList = z.object({ devices: z.array(HybridDeviceAssociation).max(64) });
export const HybridPrekeyClaim = z.object({ device: b64.length(64).optional() }).strict();

const hybridWrapBase64 = b64.min(1).max(Math.ceil(HYBRID_WRAP_JSON_BYTES * 4 / 3));
export const HybridMailboxResponse = z.object({
  items: z.array(z.object({
    transfer_id: b64.length(22),
    sender_fp: b64.length(43),
    sender_device: b64.length(87).nullish(),
    device: b64.length(64),
    prekey_id: b64.length(11).nullable(),
    wrap: hybridWrapBase64,
    created_at: z.number().int().optional(),
    expires_at: z.number().int(),
  })),
});

export const HybridDeliverRequest = z.object({
  transfer_id: b64,
  wraps: z
    .array(
      z.object({
        device: b64.length(64),
        prekey_id: b64.length(11).nullable(),
        wrap: hybridWrapBase64,
      }),
    )
    .min(1)
    .max(64),
});

export const CreatePlacementRequest = z.object({
  transfer_id: b64,
  manifest: z.unknown(),
  k: z.number().int().min(1).max(15),
  n: z.number().int().min(2).max(16),
  access_expires: z.number().int().positive(),
  hold: z.boolean().optional(),
});

/** A chain signing key authenticates each pairing offer and both subsequent confirmations. */
export const RemoteOffer = z.object({
  version: z.literal(1),
  code: z.string().min(1).max(1024),
  signer: b64.length(87),
  signature: b64.length(86),
}).strict();
export type RemoteOffer = z.infer<typeof RemoteOffer>;
export const PairingExchange = z.object({
  record: z.custom<import("../signal/contracts").InvitationRecord>((v) => !!v && typeof v === "object"),
  state: z.enum(["pending", "accepted", "declined", "cancelled", "expired", "replaced", "paired"]),
  sender: RemoteOffer.nullable(),
  recipient: RemoteOffer.nullable(),
  senderConfirmation: b64.length(86).nullable(),
  recipientConfirmation: b64.length(86).nullable(),
});
export type PairingExchange = z.infer<typeof PairingExchange>;

export const PairingFeedItem = z.object({
  id: b64.length(22),
  state: PairingExchange.shape.state,
  sender: z.boolean(),
  confirmed: z.boolean(),
  expiresAt: z.number().int(),
});
export type PairingFeedItem = z.infer<typeof PairingFeedItem>;
export const PairingFeed = z.object({ items: z.array(PairingFeedItem) });

export const CreateInvitationRequest = z.object({
  record: PairingExchange.shape.record,
  sender: RemoteOffer.optional(),
}).strict();

export const InvitationActionRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), secret: b64.length(22), recipient: RemoteOffer }).strict(),
  z.object({ action: z.literal("decline"), secret: b64.length(22) }).strict(),
  z.object({ action: z.literal("confirm"), confirmation: b64.length(86) }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("replace") }).strict(),
]);
export type InvitationAction = z.infer<typeof InvitationActionRequest>;

export const VAULT_EVENT_LIMIT = 480 * 1024;
export const VaultEvent = z.object({
  id: b64.length(22),
  packet: z.object({
    version: z.literal(2), sender: b64.length(64), recipient: b64.length(64), nonce: b64.length(16),
    ephemeral: b64.length(87), encapsulation: b64.length(2091), ciphertext: b64.min(22).max(VAULT_EVENT_LIMIT),
    signature: b64.length(6170),
  }).strict(),
  expiresAt: z.number().int().positive(),
}).strict();
export const VaultFeed = z.object({ events: z.array(VaultEvent.extend({
  seq: z.number().int().positive(), sender: b64.length(43), device: b64.length(44),
})).max(8) });
export type VaultDelivery = z.infer<typeof VaultEvent>;
