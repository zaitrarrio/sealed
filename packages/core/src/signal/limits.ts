/**
 * Frozen Signal contract limits. Packet-size proofs in tests must stay inside these bounds
 * before any client or relay change that alters key material or transport framing.
 */
export const SIGNAL_CONTRACT_VERSION = 1 as const;
export const HYBRID_SUITE = "sealed/enterprise/2/P256+ML-KEM-1024/HKDF-SHA384/AES256-GCM/ML-DSA-87";

/** Classical Direct/mailbox wraps stay at 1 KiB. Hybrid v2 wraps need a separate budget. */
export const CLASSICAL_WRAP_BYTES = 1024;
export const HYBRID_WRAP_JSON_BYTES = 16_384;
export const HYBRID_PREKEY_BUNDLE_BYTES = 16_384;
export const HYBRID_DEVICE_PUBLIC_BYTES = 65 + 1568 + 2592;

export const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
export const ML_DSA_87_SIGNATURE_BYTES = 4627;
export const P256_UNCOMPRESSED_BYTES = 65;

/** T0 QR Facet symbol. A hybrid wrap cannot ride inside one QR frame. */
export const T0_QR_SYMBOL_BYTES = 840;
export const QR_VERSION40_BINARY_BYTES = 2953;

/** A0 acoustic packet payload, used to fragment hybrid metadata. */
export const ACOUSTIC_A0_PAYLOAD_BYTES = 48;

export const PLACEMENT_STRIPE_BYTES = 4096;
export const DEFAULT_PLACEMENT = { k: 2, n: 3 } as const;
export const MAX_PLACEMENT_N = 16;
export const MAX_SITES = 8;
export const MAX_DEVICE_SHARDS = 8;

export const INVITATION_TTL_MS = 60 * 60_000;
export const INVITATION_NOTE_MAX = 180;
export const ADDRESS_MIN = 3;
export const ADDRESS_MAX = 32;

export const PERSONAL_FILE_MAX = 16 * 1024 * 1024;
export const LIBRARY_FILE_MAX = 16 * 1024 * 1024;
export const LIBRARY_MAX_FILES = 256;

export const PAIRED_MAILBOX_TTL_SECONDS = 30 * 86400;
export const SHARD_LIFECYCLE_DAYS = 31;
export const TRANSFER_LIFECYCLE_DAYS = 8;

export const FAST_MIN_PROJECTED_PX = 610;
export const FAST_MIN_CAMERA_FPS = 24;
export const FAST_PIXELS_PER_MODULE = 1.5;
export const FAST_ZOOM_COVERAGE = 0.82;
export const ASSISTED_CONTROL_MAX_BYTES = 16_384;

export const SIGNAL_PRIVATE_POLICY = "signal-private-v2";
export const SIGNAL_LEGACY_POLICY = "legacy-read-v1";
/** Descriptor stand-in when the hybrid wrap travels in the streamed payload. */
export const HYBRID_WRAP_MARKER = "hybrid-v2";
/** New private writes use hybrid wraps. Rollback flips this off and keeps readers. */
export const SIGNAL_HYBRID_WRITES = true;
export const PLACEMENT_QUOTA_BYTES = 256 * 1024 * 1024;
