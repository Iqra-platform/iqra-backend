// Reader Ledger v1 from the Iqra knowledge base.
const schema = `
CREATE TABLE account (
  id              INTEGER PRIMARY KEY CHECK (id = 1),        -- single row
  account_id      TEXT    NOT NULL,                          -- UUID v4
  rk              TEXT    NOT NULL,
  email           TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  plan            TEXT    NOT NULL DEFAULT 'free',           -- plan code from the control plane
  plan_until      INTEGER,                                   -- NULL = no end
  state           TEXT    NOT NULL DEFAULT 'active'
                  CHECK (state IN ('active','throttled','suspended','blocked','deleting')),
  state_until     INTEGER,
  state_reason    TEXT,                                      -- e.g. ladder_step_2, admin
  ladder_hour     INTEGER,                                   -- epoch hour of the counter below
  ladder_events   INTEGER NOT NULL DEFAULT 0,                -- limit hits in that hour
  flagged_at      INTEGER,                                   -- last ladder step 2, for step 3
  books_folder_id TEXT,                                      -- Iqra folder in My Drive
  adopted_at      INTEGER                                    -- first shard adoption
);

CREATE TABLE google_grant (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  refresh_enc       BLOB    NOT NULL,                        -- AES-256-GCM(nonce‖ciphertext)
  key_version       INTEGER NOT NULL,
  scopes            TEXT    NOT NULL,                        -- space separated
  access_enc        BLOB,
  access_expires_at INTEGER,
  granted_at        INTEGER NOT NULL,
  last_refresh_at   INTEGER,
  status            TEXT    NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','invalid'))
);

CREATE TABLE sessions (
  sid               TEXT    PRIMARY KEY,                     -- 's_' + 8 base32 chars
  install_id        TEXT    NOT NULL,
  platform          TEXT    NOT NULL CHECK (platform IN ('web','android')),
  app_version       TEXT    NOT NULL,
  refresh_hash      BLOB    NOT NULL,                        -- SHA-256 of the current token
  prev_refresh_hash BLOB,                                    -- the token before the last rotation
  created_at        INTEGER NOT NULL,
  last_used_at      INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,                        -- last_used_at + session.idleDays
  revoked_at        INTEGER,
  revoke_reason     TEXT CHECK (revoke_reason IN
                    ('signed_out','signed_out_all','device_limit','token_reuse','admin','expired','deleted'))
) WITHOUT ROWID;

CREATE TABLE shards (
  name          TEXT    PRIMARY KEY,                         -- e.g. library.json
  drive_file_id TEXT    NOT NULL,                            -- the committed file
  rev           INTEGER NOT NULL CHECK (rev >= 1),
  size          INTEGER NOT NULL CHECK (size >= 0),
  updated_at    INTEGER NOT NULL,
  orphan_check  INTEGER NOT NULL DEFAULT 0                   -- 1 = a superseded file may remain in Drive
) WITHOUT ROWID;

CREATE TABLE usage_day (
  day            TEXT    PRIMARY KEY,                        -- 'YYYY-MM-DD', UTC
  minute         INTEGER NOT NULL DEFAULT 0,                 -- epoch minute of the two counters below
  minute_writes  INTEGER NOT NULL DEFAULT 0,                 -- Drive-costing writes in that minute
  minute_units   INTEGER NOT NULL DEFAULT 0,
  drive_units    INTEGER NOT NULL DEFAULT 0,                 -- reserved + committed
  sync_writes    INTEGER NOT NULL DEFAULT 0,
  sync_reads     INTEGER NOT NULL DEFAULT 0,
  sync_conflicts INTEGER NOT NULL DEFAULT 0,
  sync_checks    INTEGER NOT NULL DEFAULT 0,                 -- flushed from memory
  other_requests INTEGER NOT NULL DEFAULT 0,                 -- flushed from memory
  down_count     INTEGER NOT NULL DEFAULT 0,
  down_bytes     INTEGER NOT NULL DEFAULT 0,                 -- daily cap; excludes restore
  restore_bytes  INTEGER NOT NULL DEFAULT 0,
  up_count       INTEGER NOT NULL DEFAULT 0,
  up_bytes       INTEGER NOT NULL DEFAULT 0,
  calendar_calls INTEGER NOT NULL DEFAULT 0,
  shard_bytes_up INTEGER NOT NULL DEFAULT 0,
  limit_hits     TEXT    NOT NULL DEFAULT '{}',              -- {"books.down.bytesPerDay": 2}
  marks          TEXT    NOT NULL DEFAULT '{}',              -- {"books.down.bytesPerDay": {"pct": 75, "at": …}}
  reported_at    INTEGER                                     -- set when the daily report is accepted
) WITHOUT ROWID;

CREATE TABLE restore_grants (
  install_id   TEXT    PRIMARY KEY,
  window_start INTEGER NOT NULL,                             -- 30-day window start
  bytes_used   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE overrides (
  key        TEXT    PRIMARY KEY,                            -- a limits key, e.g. session.maxDevices
  value      TEXT    NOT NULL,                               -- JSON value
  reason     TEXT    NOT NULL,
  set_by     TEXT    NOT NULL,
  set_at     INTEGER NOT NULL,
  expires_at INTEGER
) WITHOUT ROWID;

CREATE TABLE outbox (
  id         TEXT    PRIMARY KEY,                            -- ULID; also the idempotency key
  kind       TEXT    NOT NULL,                               -- see the message catalogue
  payload    TEXT    NOT NULL,                               -- JSON, schema per kind
  created_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  next_at    INTEGER NOT NULL
) WITHOUT ROWID;
`;

export function migrate(storage: DurableObjectStorage) {
  storage.transactionSync(() => {
    const sql = storage.sql;
    // The Workers SQLite authorizer blocks PRAGMA user_version.
    sql.exec('CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)');
    const version = sql.exec<{ version: number }>('SELECT version FROM schema_version WHERE id = 1').toArray()[0]?.version ?? 0;
    if (version > 2) throw new Error('Unsupported Reader Ledger schema');
    if (version === 0) sql.exec(schema);
    if (version < 2) {
      sql.exec('ALTER TABLE account ADD COLUMN name TEXT');
      sql.exec('ALTER TABLE account ADD COLUMN picture TEXT');
      sql.exec('INSERT OR REPLACE INTO schema_version (id, version) VALUES (1, 2)');
    }
    // Additive usage schema. Older Gateway builds can still open this Reader Ledger.
    sql.exec(`
        CREATE TABLE IF NOT EXISTS usage_reservations (
          id TEXT PRIMARY KEY,
          day TEXT NOT NULL REFERENCES usage_day(day) ON DELETE CASCADE,
          minute INTEGER NOT NULL,
          install_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          est_units INTEGER NOT NULL CHECK (est_units >= 0),
          est_bytes INTEGER NOT NULL CHECK (est_bytes >= 0),
          restore_start INTEGER,
          settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1))
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS usage_reservations_by_day ON usage_reservations(day);
        CREATE TABLE IF NOT EXISTS reading_sync_usage (
          day TEXT PRIMARY KEY REFERENCES usage_day(day) ON DELETE CASCADE,
          journal_ops INTEGER NOT NULL DEFAULT 0,
          checkpoint_requests INTEGER NOT NULL DEFAULT 0,
          checkpoint_units INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS foreground_activity (
          day TEXT PRIMARY KEY REFERENCES usage_day(day) ON DELETE CASCADE,
          country TEXT,
          plan TEXT NOT NULL CHECK (plan IN ('free','subscriber'))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_measurement_reservations (
          id TEXT PRIMARY KEY REFERENCES usage_reservations(id) ON DELETE CASCADE,
          policy TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_measurement_totals (
          day TEXT NOT NULL REFERENCES usage_day(day) ON DELETE CASCADE,
          limit_key TEXT NOT NULL,
          window_id TEXT NOT NULL,
          value INTEGER NOT NULL,
          PRIMARY KEY(day, limit_key, window_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_measurement_samples (
          day TEXT NOT NULL REFERENCES usage_day(day) ON DELETE CASCADE,
          limit_key TEXT NOT NULL,
          plan TEXT NOT NULL,
          configured TEXT NOT NULL,
          reached TEXT NOT NULL,
          PRIMARY KEY(day, limit_key, plan)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_seed_floors (
          day TEXT PRIMARY KEY REFERENCES usage_day(day) ON DELETE CASCADE,
          counters TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS restore_usage_marks (
          install_id TEXT PRIMARY KEY REFERENCES restore_grants(install_id) ON DELETE CASCADE,
          window_start INTEGER NOT NULL,
          crossed TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS outbox_delivery_by_time ON outbox(next_at, created_at, id);
        CREATE TABLE IF NOT EXISTS daily_outbox (
          day TEXT PRIMARY KEY REFERENCES usage_day(day) ON DELETE CASCADE,
          event_id TEXT NOT NULL UNIQUE REFERENCES outbox(id) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS maintenance_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          alarm_at INTEGER,
          last_pruned_use INTEGER
        );
        CREATE TABLE IF NOT EXISTS deletion_job (
          id INTEGER PRIMARY KEY CHECK (id = 1), ticket TEXT NOT NULL, wipe INTEGER NOT NULL,
          stage TEXT NOT NULL CHECK (stage IN ('wipe','revoke','event','erase')),
          attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, requested_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS blocked_grant_revocation (
          id INTEGER PRIMARY KEY CHECK (id = 1), attempts INTEGER NOT NULL, next_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS entitlement_snapshot (
          account_id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL CHECK (revision > 0),
          plan TEXT NOT NULL CHECK (plan IN ('free','subscriber')),
          plan_until INTEGER
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS admin_access_snapshot (
          account_id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL CHECK (revision > 0),
          blocked INTEGER NOT NULL CHECK (blocked IN (0,1))
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS admin_deliveries (
          id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
        ) WITHOUT ROWID;
    `);
  });
}
