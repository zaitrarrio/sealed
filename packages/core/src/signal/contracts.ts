/**
 * Versioned Signal contracts. Clients and the relay share these shapes; tests freeze the
 * size and failure states so parallel workstreams can build against fixtures.
 */
import type { Packet, PublicDevice } from "../enterprise/crypto";
import { SIGNAL_CONTRACT_VERSION } from "./limits";

export type SignalMode =
  | "direct"
  | "room"
  | "paired"
  | "airgap"
  | "sound"
  | "vault"
  | "personal";

export type InvitationState =
  | "pending"
  | "accepted"
  | "declined"
  | "cancelled"
  | "expired"
  | "replaced";

export type PlacementKind = "site" | "device";

export interface HybridBinding {
  version: typeof SIGNAL_CONTRACT_VERSION;
  device: PublicDevice;
  protection: "software" | "browser" | "secure-enclave" | "strongbox" | "tee";
  chainFingerprint?: string;
  issued: number;
  signature: string;
}

export interface HybridPrekeyPublic {
  version: typeof SIGNAL_CONTRACT_VERSION;
  id: string;
  agreement: string;
  kem: string;
  signing: string;
  deviceId: string;
  expires: number;
  signature: string;
}

export interface HybridWrap {
  version: typeof SIGNAL_CONTRACT_VERSION;
  suite: "hybrid-v2";
  mode: SignalMode;
  transferId: string;
  recipient: string;
  prekeyId: string | null;
  policy: string;
  revision: number;
  expires: number;
  packet: Packet;
}

export interface InvitationRecord {
  version: typeof SIGNAL_CONTRACT_VERSION;
  id: string;
  from: string;
  toAddress: string | null;
  linkSecretHash: string;
  note: string;
  createdAt: number;
  expiresAt: number;
  state: InvitationState;
  fromDevice: PublicDevice;
  signature: string;
}

export interface DirectoryRecord {
  version: typeof SIGNAL_CONTRACT_VERSION;
  address: string;
  fingerprint: string;
  discoverable: boolean;
  hybridDevice: PublicDevice;
  updatedAt: number;
}

export interface PlacementSlot {
  index: number;
  kind: PlacementKind;
  domain: string;
  digest: string;
  bytes: number;
}

export interface PlacementManifest {
  version: typeof SIGNAL_CONTRACT_VERSION;
  transferId: string;
  k: number;
  n: number;
  stripeBytes: number;
  originalBytes: number;
  paddedBytes: number;
  slots: PlacementSlot[];
  digest: string;
  hold: boolean;
  accessExpires: number;
  physicalExpires: number;
  revision: number;
}

export interface ShardAck {
  version: typeof SIGNAL_CONTRACT_VERSION;
  transferId: string;
  slot: number;
  digest: string;
  storedAt: number;
  signature: string;
}

export type GrantPermission = "read" | "edit" | "send";

export interface AccessGrant {
  version: typeof SIGNAL_CONTRACT_VERSION;
  id: string;
  vaultId: string;
  requestId: string;
  requester: string;
  permission: GrantPermission;
  purpose: string;
  expiresAt: number;
  signature: string;
}

export type ReceiptKind = "delivery" | "open" | "export" | "deny" | "expire";

export interface SignalReceiptRef {
  version: typeof SIGNAL_CONTRACT_VERSION;
  kind: ReceiptKind;
  request: string;
  checkpoint: string;
}

export type SignalFailure =
  | "incompatible-recipient"
  | "classical-copy-refused"
  | "wrong-recipient"
  | "replay"
  | "expired"
  | "revoked-device"
  | "downgrade"
  | "insufficient-shards"
  | "insufficient-quorum"
  | "missing-owner"
  | "denied"
  | "withdrawn"
  | "hold"
  | "quota"
  | "placement-domain";

export interface RecoveryCounts {
  storageHave: number;
  storageNeed: number;
  storageTotal: number;
  approvalsHave: number;
  approvalsNeed: number;
  ownerRequired: boolean;
  ownerPresent: boolean;
}

export const SIGNAL_FAILURE_TEXT: Record<SignalFailure, string> = {
  "incompatible-recipient": "This recipient cannot open a hybrid post-quantum transfer.",
  "classical-copy-refused": "Sealed will not wrap the same file key with a classical-only key.",
  "wrong-recipient": "This package is bound to a different device.",
  replay: "This package was already handled.",
  expired: "This package has expired.",
  "revoked-device": "That device is no longer active.",
  downgrade: "A hybrid transfer cannot fall back to the classical suite.",
  "insufficient-shards": "Not enough storage fragments are available to restore the ciphertext.",
  "insufficient-quorum": "Not enough custodians have approved access.",
  "missing-owner": "Circle Vault also requires the owner.",
  denied: "A custodian denied this request.",
  withdrawn: "The requester withdrew this request.",
  hold: "A preservation hold is in effect.",
  quota: "This account is over its storage quota.",
  "placement-domain": "Two copies in the same failure domain do not count as independent.",
};
