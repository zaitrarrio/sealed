-- One immutable hybrid key per authenticated chain device. An old singleton
-- has no proof of its owner, so never manufacture a signature from it.
CREATE TABLE hybrid_associations (
  fp TEXT NOT NULL,
  chain_device TEXT NOT NULL,
  signer TEXT NOT NULL,
  hybrid_id TEXT NOT NULL,
  hybrid_device TEXT NOT NULL,
  signature TEXT,
  PRIMARY KEY (fp, chain_device),
  UNIQUE (fp, hybrid_id)
);

-- NULL routing data denotes pre-upgrade entries. Keep their ciphertext intact.
ALTER TABLE hybrid_prekeys ADD COLUMN claimed_by TEXT;
ALTER TABLE hybrid_mailbox ADD COLUMN recipient_device TEXT;
ALTER TABLE hybrid_mailbox ADD COLUMN sender_device TEXT;
ALTER TABLE hybrid_mailbox ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0;
CREATE INDEX hybrid_inbox ON hybrid_mailbox(recipient_fp, recipient_device, acknowledged, expires_at);
CREATE INDEX hybrid_mailbox_expiry ON hybrid_mailbox(expires_at);
CREATE INDEX hybrid_prekey_expiry ON hybrid_prekeys(expires_at);
CREATE UNIQUE INDEX hybrid_one_time ON hybrid_mailbox(recipient_fp, device, prekey_id)
  WHERE recipient_device IS NOT NULL AND prekey_id IS NOT NULL;
