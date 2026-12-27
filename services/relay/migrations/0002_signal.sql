-- Signal v2: directory, durable invitations, hybrid prekeys/mailbox and placement metadata.

CREATE TABLE directory (
  address        TEXT PRIMARY KEY,
  fp             TEXT NOT NULL,
  discoverable   INTEGER NOT NULL DEFAULT 0,
  hybrid_device  TEXT NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX directory_fp ON directory (fp);

CREATE TABLE invitations (
  id               TEXT PRIMARY KEY,
  from_fp          TEXT NOT NULL,
  to_address       TEXT,
  to_fp            TEXT,
  secret_hash      TEXT NOT NULL,
  record           TEXT NOT NULL,
  state            TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL
);
CREATE INDEX invitations_from ON invitations (from_fp, state);
CREATE INDEX invitations_to ON invitations (to_fp, state);

CREATE TABLE hybrid_prekeys (
  fp          TEXT NOT NULL,
  device      TEXT NOT NULL,
  prekey_id   TEXT NOT NULL,
  bundle      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  claimed     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (fp, device, prekey_id)
);

CREATE TABLE hybrid_mailbox (
  transfer_id   TEXT NOT NULL,
  recipient_fp  TEXT NOT NULL,
  device        TEXT NOT NULL,
  sender_fp     TEXT NOT NULL,
  prekey_id     TEXT,
  wrap          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY (transfer_id, recipient_fp, device)
);

CREATE TABLE placements (
  transfer_id     TEXT PRIMARY KEY,
  owner_fp        TEXT NOT NULL,
  manifest        TEXT NOT NULL,
  k               INTEGER NOT NULL,
  n               INTEGER NOT NULL,
  hold            INTEGER NOT NULL DEFAULT 0,
  access_expires  INTEGER NOT NULL,
  physical_expires INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE shards (
  transfer_id  TEXT NOT NULL,
  slot         INTEGER NOT NULL,
  domain       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  digest       TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  stored_at    INTEGER,
  ack          TEXT,
  PRIMARY KEY (transfer_id, slot)
);
