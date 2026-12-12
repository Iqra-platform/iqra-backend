--liquibase formatted sql

--changeset iqra:002-analytics dbms:postgresql
-- Partitioned unique keys must include day. The unpartitioned registry owns global event IDs.
CREATE TABLE iqra.reader_usage_daily_event_ids (
    event_id text PRIMARY KEY CHECK (event_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
    account_id uuid NOT NULL REFERENCES iqra.accounts(id) ON DELETE CASCADE,
    day date NOT NULL,
    UNIQUE (event_id, account_id, day)
);
CREATE INDEX reader_usage_daily_event_ids_account ON iqra.reader_usage_daily_event_ids (account_id);
CREATE INDEX reader_usage_daily_event_ids_day ON iqra.reader_usage_daily_event_ids (day);

CREATE TABLE iqra.reader_usage_daily (
    account_id uuid NOT NULL REFERENCES iqra.accounts(id) ON DELETE CASCADE,
    day date NOT NULL,
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    event_id text NOT NULL,
    sync_checks integer NOT NULL DEFAULT 0 CHECK (sync_checks >= 0),
    sync_writes integer NOT NULL DEFAULT 0 CHECK (sync_writes >= 0),
    sync_reads integer NOT NULL DEFAULT 0 CHECK (sync_reads >= 0),
    sync_conflicts integer NOT NULL DEFAULT 0 CHECK (sync_conflicts >= 0),
    other_requests integer NOT NULL DEFAULT 0 CHECK (other_requests >= 0),
    drive_units integer NOT NULL DEFAULT 0 CHECK (drive_units >= 0),
    down_count integer NOT NULL DEFAULT 0 CHECK (down_count >= 0),
    down_bytes bigint NOT NULL DEFAULT 0 CHECK (down_bytes >= 0),
    restore_bytes bigint NOT NULL DEFAULT 0 CHECK (restore_bytes >= 0),
    up_count integer NOT NULL DEFAULT 0 CHECK (up_count >= 0),
    up_bytes bigint NOT NULL DEFAULT 0 CHECK (up_bytes >= 0),
    shard_bytes_up bigint NOT NULL DEFAULT 0 CHECK (shard_bytes_up >= 0),
    calendar_calls integer NOT NULL DEFAULT 0 CHECK (calendar_calls >= 0),
    limit_hits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limit_hits) = 'object'),
    max_pct jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(max_pct) = 'object'),
    est_cost_usd numeric(12,8) CHECK (est_cost_usd >= 0),
    PRIMARY KEY (account_id, day),
    FOREIGN KEY (event_id, account_id, day)
        REFERENCES iqra.reader_usage_daily_event_ids (event_id, account_id, day)
        ON DELETE CASCADE
) PARTITION BY RANGE (day);
CREATE INDEX reader_usage_daily_day_plan ON iqra.reader_usage_daily (day, plan_code);

CREATE TABLE iqra.reader_usage_monthly (
    account_id uuid NOT NULL REFERENCES iqra.accounts(id) ON DELETE CASCADE,
    month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    active_days smallint NOT NULL CHECK (active_days BETWEEN 0 AND 31),
    sync_checks bigint NOT NULL DEFAULT 0 CHECK (sync_checks >= 0),
    sync_writes bigint NOT NULL DEFAULT 0 CHECK (sync_writes >= 0),
    sync_reads bigint NOT NULL DEFAULT 0 CHECK (sync_reads >= 0),
    sync_conflicts bigint NOT NULL DEFAULT 0 CHECK (sync_conflicts >= 0),
    other_requests bigint NOT NULL DEFAULT 0 CHECK (other_requests >= 0),
    drive_units bigint NOT NULL DEFAULT 0 CHECK (drive_units >= 0),
    down_count bigint NOT NULL DEFAULT 0 CHECK (down_count >= 0),
    down_bytes bigint NOT NULL DEFAULT 0 CHECK (down_bytes >= 0),
    restore_bytes bigint NOT NULL DEFAULT 0 CHECK (restore_bytes >= 0),
    up_count bigint NOT NULL DEFAULT 0 CHECK (up_count >= 0),
    up_bytes bigint NOT NULL DEFAULT 0 CHECK (up_bytes >= 0),
    shard_bytes_up bigint NOT NULL DEFAULT 0 CHECK (shard_bytes_up >= 0),
    calendar_calls bigint NOT NULL DEFAULT 0 CHECK (calendar_calls >= 0),
    limit_hits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limit_hits) = 'object'),
    max_pct jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(max_pct) = 'object'),
    est_cost_usd numeric(12,6) CHECK (est_cost_usd >= 0),
    PRIMARY KEY (account_id, month)
);
CREATE INDEX reader_usage_monthly_month_plan ON iqra.reader_usage_monthly (month, plan_code);

CREATE TABLE iqra.usage_threshold_events (
    event_id text PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id) ON DELETE CASCADE,
    at timestamptz NOT NULL,
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    limit_key text NOT NULL,
    time_window text NOT NULL CHECK (time_window IN ('minute', 'day', '7d', '30d', 'month')),
    pct smallint NOT NULL CHECK (pct BETWEEN 1 AND 100),
    value bigint NOT NULL CHECK (value >= 0),
    limit_value bigint NOT NULL CHECK (limit_value >= 0),
    blocked boolean NOT NULL,
    CHECK (NOT blocked OR pct = 100)
);
CREATE INDEX usage_threshold_events_limit_at ON iqra.usage_threshold_events (limit_key, at);
CREATE INDEX usage_threshold_events_account_at ON iqra.usage_threshold_events (account_id, at DESC);
CREATE INDEX usage_threshold_events_at ON iqra.usage_threshold_events (at);

CREATE TABLE iqra.usage_rollup (
    period text NOT NULL CHECK (period IN ('day', 'month')),
    period_start date NOT NULL,
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    metric text NOT NULL,
    readers integer NOT NULL CHECK (readers >= 0),
    total numeric NOT NULL CHECK (total >= 0),
    avg numeric NOT NULL CHECK (avg >= 0),
    p50 numeric NOT NULL CHECK (p50 >= 0),
    p95 numeric NOT NULL CHECK (p95 >= p50),
    p99 numeric NOT NULL CHECK (p99 >= p95),
    max numeric NOT NULL CHECK (max >= p99),
    PRIMARY KEY (period, period_start, plan_code, metric),
    CHECK (period <> 'month' OR EXTRACT(DAY FROM period_start) = 1)
);

CREATE TABLE iqra.limit_rollup (
    period text NOT NULL CHECK (period IN ('day', 'month')),
    period_start date NOT NULL,
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    limit_key text NOT NULL,
    active_readers integer NOT NULL CHECK (active_readers >= 0),
    readers_ge jsonb NOT NULL CHECK (jsonb_typeof(readers_ge) = 'object'),
    blocked_requests integer NOT NULL CHECK (blocked_requests >= 0),
    readers_blocked integer NOT NULL CHECK (readers_blocked BETWEEN 0 AND active_readers),
    PRIMARY KEY (period, period_start, plan_code, limit_key),
    CHECK (period <> 'month' OR EXTRACT(DAY FROM period_start) = 1)
);

CREATE TABLE iqra.cost_rates (
    metric text NOT NULL,
    unit_cost_usd numeric(14,10) NOT NULL CHECK (unit_cost_usd >= 0),
    effective_from date NOT NULL,
    source text NOT NULL,
    PRIMARY KEY (metric, effective_from)
);

CREATE TABLE iqra.governor_daily (
    day date NOT NULL,
    shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 15),
    drive_units bigint NOT NULL CHECK (drive_units >= 0),
    egress_bytes bigint NOT NULL CHECK (egress_bytes >= 0),
    peak_units_per_min integer NOT NULL CHECK (peak_units_per_min >= 0),
    defer_minutes integer NOT NULL CHECK (defer_minutes BETWEEN 0 AND 1440),
    essential_minutes integer NOT NULL CHECK (essential_minutes BETWEEN 0 AND 1440),
    PRIMARY KEY (day, shard)
);

-- Store diagnostics only. Invalid event bodies could contain reader data.
CREATE TABLE iqra.ingest_dead_letters (
    id uuid PRIMARY KEY,
    received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    message_index integer NOT NULL CHECK (message_index BETWEEN 0 AND 99),
    event_id text CHECK (event_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
    event_kind text CHECK (event_kind IN (
        'account.created', 'account.deleted', 'account.state', 'limit.hit',
        'abuse.flag', 'usage.daily', 'governor.daily'
    )),
    reason_code text NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$')
);
CREATE INDEX ingest_dead_letters_received ON iqra.ingest_dead_letters (received_at);

--rollback DROP TABLE iqra.ingest_dead_letters;
--rollback DROP TABLE iqra.governor_daily;
--rollback DROP TABLE iqra.cost_rates;
--rollback DROP TABLE iqra.limit_rollup;
--rollback DROP TABLE iqra.usage_rollup;
--rollback DROP TABLE iqra.usage_threshold_events;
--rollback DROP TABLE iqra.reader_usage_monthly;
--rollback DROP TABLE iqra.reader_usage_daily;
--rollback DROP TABLE iqra.reader_usage_daily_event_ids;
