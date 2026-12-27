/** Signal v2 relay contract. Classical v1 wraps stay at 1 KiB; hybrid wraps use this budget. */
import { z } from "zod";
import { HYBRID_PREKEY_BUNDLE_BYTES, HYBRID_WRAP_JSON_BYTES } from "../signal/limits";

const b64 = z.string().regex(/^[A-Za-z0-9_-]*$/, "base64url");

export const SignalPaths = {
  directory: (address: string) => `/v2/directory/${encodeURIComponent(address)}`,
  myDirectory: () => `/v2/directory`,
  invitations: () => `/v2/invitations`,
  invitation: (id: string) => `/v2/invitations/${id}`,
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

export const CreateInvitationRequest = z.object({
  record: z.unknown(),
});

export const InvitationActionRequest = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  secret: b64.optional(),
});

export const HybridDeliverRequest = z.object({
  transfer_id: b64,
  wraps: z
    .array(
      z.object({
        device: b64,
        prekey_id: b64.nullable(),
        wrap: z.string().min(1),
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
