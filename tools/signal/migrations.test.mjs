/** Upgrade coverage for existing customer rows. Worker tests exercise the same SQL against fresh local D1. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const base = new URL("../../services/relay/migrations/", import.meta.url);
const files = readdirSync(base).filter((name) => name.endsWith(".sql")).sort();
const read = (name) => readFileSync(new URL(name, base), "utf8");

function migrate(db, names) {
  for (const name of names) {
    if (db.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").get(name)) continue;
    db.exec("BEGIN");
    try {
      db.exec(read(name));
      db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

test("0005 preserves pre-upgrade invitations and ciphertext across interruption, rollback and repeat", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)");
    migrate(db, files.filter((name) => name < "0005"));
    db.exec("INSERT INTO invitations VALUES ('one','alice',NULL,NULL,'hash','opaque record','pending',12,45)");
    db.exec("INSERT INTO hybrid_mailbox VALUES ('transfer','bob','phone','alice',NULL,'encrypted bytes',12,45)");
    const original = db.prepare("SELECT * FROM invitations").get();
    const mailbox = db.prepare("SELECT * FROM hybrid_mailbox").get();
    db.exec("BEGIN");
    db.exec(read("0005_signal_pairing.sql").split(";")[0]);
    db.exec("ROLLBACK");
    assert.deepEqual(db.prepare("SELECT * FROM invitations").get(), original);
    migrate(db, files);
    migrate(db, files);
    const upgraded = db.prepare("SELECT * FROM invitations").get();
    assert.deepEqual({ ...upgraded }, { ...original, sender_offer: null, recipient_offer: null, sender_confirmation: null, recipient_confirmation: null });
    assert.deepEqual(db.prepare("SELECT * FROM hybrid_mailbox").get(), mailbox);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n, files.length);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally { db.close(); }
});
