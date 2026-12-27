-- Short-lived opaque, signed vault messages. No vault ID, names, purpose or vote result.
CREATE TABLE signal_vault_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  sender TEXT NOT NULL,
  device TEXT NOT NULL,
  recipient TEXT NOT NULL,
  packet TEXT NOT NULL,
  expires INTEGER NOT NULL,
  UNIQUE(sender, id)
);
CREATE INDEX signal_vault_recipient ON signal_vault_events(recipient, seq);
CREATE INDEX signal_vault_expiry ON signal_vault_events(expires);
