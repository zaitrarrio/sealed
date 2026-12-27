-- Hybrid claim binding, sender devices, and independent device-shard custody.

CREATE TABLE hybrid_devices (
  fp             TEXT PRIMARY KEY,
  hybrid_device  TEXT NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE TABLE claim_hybrid (
  transfer_id    TEXT NOT NULL,
  claim_id       TEXT NOT NULL,
  hybrid_device  TEXT NOT NULL,
  wrap           TEXT,
  PRIMARY KEY (transfer_id, claim_id)
);

CREATE TABLE transfer_hybrid (
  transfer_id    TEXT PRIMARY KEY,
  hybrid_device  TEXT NOT NULL
);
