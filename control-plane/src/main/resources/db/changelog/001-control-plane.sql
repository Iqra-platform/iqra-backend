--liquibase formatted sql

--changeset iqra:001-control-plane dbms:postgresql
CREATE TABLE iqra.plans (
    code text PRIMARY KEY,
    name text NOT NULL,
    limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limits) = 'object'),
    active boolean NOT NULL DEFAULT true
);

INSERT INTO iqra.plans (code, name)
VALUES ('free', 'Free'), ('subscriber', 'Subscriber');

CREATE TABLE iqra.accounts (
    id uuid PRIMARY KEY,
    rk text NOT NULL UNIQUE CHECK (rk <> ''),
    email text,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    state text NOT NULL DEFAULT 'active'
        CHECK (state IN ('active', 'throttled', 'suspended', 'blocked', 'deleting')),
    plan_code text NOT NULL DEFAULT 'free' REFERENCES iqra.plans(code),
    deleted_at timestamptz,
    CONSTRAINT accounts_cleared_email CHECK (deleted_at IS NULL OR email IS NULL)
);
CREATE INDEX accounts_email_search ON iqra.accounts (lower(email) text_pattern_ops) WHERE email IS NOT NULL;

CREATE TABLE iqra.subscriptions (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id) ON DELETE CASCADE,
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    source text NOT NULL CHECK (source IN ('play', 'web', 'manual')),
    external_ref text,
    status text NOT NULL,
    current_period_end timestamptz,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (source, external_ref)
);
CREATE INDEX subscriptions_account ON iqra.subscriptions (account_id);

CREATE TABLE iqra.admin_users (
    email text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('owner', 'support')),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE iqra.audit_log (
    id uuid PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actor text NOT NULL,
    action text NOT NULL,
    target_type text NOT NULL,
    target_id text NOT NULL,
    reason text NOT NULL CHECK (btrim(reason) <> ''),
    before jsonb,
    after jsonb
);
CREATE INDEX audit_log_at ON iqra.audit_log (at DESC, id);
CREATE INDEX audit_log_target ON iqra.audit_log (target_type, target_id, at DESC);

CREATE TABLE iqra.abuse_cases (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    opened_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    trigger text NOT NULL,
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'actioned', 'dismissed')),
    notes text,
    closed_at timestamptz CHECK (closed_at >= opened_at)
);
CREATE INDEX abuse_cases_account ON iqra.abuse_cases (account_id, opened_at DESC);
CREATE INDEX abuse_cases_queue ON iqra.abuse_cases (state, opened_at DESC);

CREATE TABLE iqra.abuse_markers (
    sub_hash text PRIMARY KEY CHECK (sub_hash ~ '^[0-9a-f]{64}$'),
    state text NOT NULL CHECK (state IN ('suspended', 'blocked')),
    until timestamptz,
    case_id uuid REFERENCES iqra.abuse_cases(id) ON DELETE SET NULL,
    CHECK (state <> 'suspended' OR until IS NOT NULL)
);
CREATE INDEX abuse_markers_expiry ON iqra.abuse_markers (until) WHERE until IS NOT NULL;
CREATE INDEX abuse_markers_case ON iqra.abuse_markers (case_id);

CREATE TABLE iqra.processed_events (
    event_id text PRIMARY KEY CHECK (event_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
    kind text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX processed_events_received ON iqra.processed_events (received_at);

--rollback DROP TABLE iqra.processed_events;
--rollback DROP TABLE iqra.abuse_markers;
--rollback DROP TABLE iqra.abuse_cases;
--rollback DROP TABLE iqra.audit_log;
--rollback DROP TABLE iqra.admin_users;
--rollback DROP TABLE iqra.subscriptions;
--rollback DROP TABLE iqra.accounts;
--rollback DROP TABLE iqra.plans;
