-- Opt-in assisted optical control. Payloads never carry file bytes.

CREATE TABLE assist_control (
  stream_id   TEXT PRIMARY KEY,
  fp          TEXT NOT NULL,
  control     TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
