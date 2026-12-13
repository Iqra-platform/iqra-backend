export function migrateReadingJournal(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS sync_state (
      id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL,
      head INTEGER NOT NULL DEFAULT 0, floor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS change_log (
      rev INTEGER PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
      record_key TEXT NOT NULL, received_at INTEGER NOT NULL,
      payload_enc BLOB NOT NULL, key_version INTEGER NOT NULL CHECK(key_version > 0),
      winner INTEGER NOT NULL CHECK(winner IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS change_log_winner ON change_log(record_key, rev DESC) WHERE winner=1;
    CREATE TABLE IF NOT EXISTS sync_records (
      record_key TEXT PRIMARY KEY, winner_rev INTEGER NOT NULL REFERENCES change_log(rev)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS sync_admission (
      day TEXT PRIMARY KEY, minute INTEGER NOT NULL, minute_count INTEGER NOT NULL, day_count INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
}
