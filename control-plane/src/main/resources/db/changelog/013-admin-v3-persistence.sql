--liquibase formatted sql

--changeset iqra:013-admin-report-snapshots dbms:postgresql
CREATE TABLE iqra.admin_report_snapshots (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('usage')),
    period_from date NOT NULL,
    period_through date NOT NULL CHECK (period_through >= period_from),
    reporting_zone text NOT NULL CHECK (reporting_zone = 'UTC'),
    format_version integer NOT NULL CHECK (format_version > 0),
    generated_at timestamptz NOT NULL,
    coverage jsonb NOT NULL CHECK (jsonb_typeof(coverage) = 'object'),
    metrics jsonb NOT NULL CHECK (jsonb_typeof(metrics) = 'object')
);
CREATE INDEX admin_report_latest ON iqra.admin_report_snapshots
    (kind, period_from, period_through, reporting_zone, format_version, generated_at DESC, id DESC);
CREATE INDEX admin_report_generated ON iqra.admin_report_snapshots (generated_at DESC);
GRANT SELECT, INSERT ON iqra.admin_report_snapshots TO iqra_app;
--rollback DROP TABLE iqra.admin_report_snapshots;

--changeset iqra:013-entitlement-coupons dbms:postgresql
CREATE TABLE iqra.entitlement_grants (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    source text NOT NULL CHECK (source IN ('coupon', 'manual', 'paid', 'trial')),
    source_id uuid NOT NULL,
    starts_at timestamptz NOT NULL,
    expires_at timestamptz CHECK (expires_at > starts_at),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (source, source_id),
    UNIQUE (id, account_id)
);
CREATE INDEX entitlement_grants_account ON iqra.entitlement_grants (account_id, starts_at, expires_at);

CREATE TABLE iqra.entitlement_revocations (
    grant_id uuid PRIMARY KEY REFERENCES iqra.entitlement_grants(id),
    revoked_at timestamptz NOT NULL,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500)
);

CREATE TABLE iqra.account_entitlement_revisions (
    account_id uuid PRIMARY KEY REFERENCES iqra.accounts(id),
    revision bigint NOT NULL CHECK (revision > 0)
);

CREATE TABLE iqra.entitlement_deliveries (
    id uuid PRIMARY KEY,
    grant_id uuid NOT NULL,
    account_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    state text NOT NULL CHECK (state IN ('pending', 'confirmed', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (account_id, revision),
    FOREIGN KEY (grant_id, account_id) REFERENCES iqra.entitlement_grants(id, account_id)
);
CREATE INDEX entitlement_delivery_due ON iqra.entitlement_deliveries (next_attempt_at, id) WHERE state <> 'confirmed';

CREATE TABLE iqra.coupon_campaigns (
    id uuid PRIMARY KEY,
    code_digest bytea NOT NULL UNIQUE CHECK (octet_length(code_digest) = 32),
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 100),
    plan_code text NOT NULL REFERENCES iqra.plans(code) CHECK (plan_code <> 'free'),
    duration_months integer NOT NULL CHECK (duration_months > 0),
    claim_before timestamptz NOT NULL,
    redemption_cap integer NOT NULL CHECK (redemption_cap > 0),
    redeemed integer NOT NULL DEFAULT 0 CHECK (redeemed BETWEEN 0 AND redemption_cap),
    paused boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (claim_before > created_at)
);

CREATE TABLE iqra.coupon_redemptions (
    id uuid PRIMARY KEY,
    campaign_id uuid NOT NULL REFERENCES iqra.coupon_campaigns(id),
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    grant_id uuid NOT NULL UNIQUE,
    redeemed_at timestamptz NOT NULL,
    UNIQUE (campaign_id, account_id),
    FOREIGN KEY (grant_id, account_id) REFERENCES iqra.entitlement_grants(id, account_id)
);
CREATE VIEW iqra.confirmed_coupon_access AS
SELECT DISTINCT ON (g.account_id) g.account_id,g.plan_code,g.expires_at
FROM iqra.entitlement_grants g JOIN iqra.entitlement_deliveries d ON d.grant_id=g.id
WHERE g.source='coupon' AND d.state='confirmed'
  AND g.starts_at<=CURRENT_TIMESTAMP AND g.expires_at>CURRENT_TIMESTAMP
  AND NOT EXISTS (SELECT 1 FROM iqra.entitlement_revocations r WHERE r.grant_id=g.id AND r.revoked_at<=CURRENT_TIMESTAMP)
ORDER BY g.account_id,g.starts_at DESC,g.id DESC;
GRANT SELECT ON iqra.confirmed_coupon_access TO iqra_app;
GRANT SELECT, INSERT ON iqra.entitlement_grants, iqra.entitlement_revocations, iqra.coupon_redemptions TO iqra_app;
GRANT SELECT, INSERT, UPDATE ON iqra.coupon_campaigns, iqra.entitlement_deliveries, iqra.account_entitlement_revisions TO iqra_app;
--rollback DROP VIEW iqra.confirmed_coupon_access;
--rollback DROP TABLE iqra.coupon_redemptions, iqra.coupon_campaigns, iqra.entitlement_deliveries, iqra.account_entitlement_revisions, iqra.entitlement_revocations, iqra.entitlement_grants;

--changeset iqra:013-payment-ledger dbms:postgresql
ALTER TABLE iqra.subscriptions ADD CONSTRAINT subscription_account_unique UNIQUE (id, account_id);
CREATE TABLE iqra.billing_orders (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    plan_code text NOT NULL REFERENCES iqra.plans(code),
    subscription_id uuid,
    environment text NOT NULL CHECK (environment IN ('test', 'live')),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (id, account_id, currency),
    UNIQUE (id, environment),
    FOREIGN KEY (subscription_id, account_id) REFERENCES iqra.subscriptions(id, account_id)
);

CREATE TABLE iqra.billing_attempts (
    id uuid PRIMARY KEY,
    order_id uuid NOT NULL,
    provider text NOT NULL,
    merchant text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('test', 'live')),
    provider_order_ref text,
    provider_attempt_ref text,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (provider, merchant, environment, provider_attempt_ref),
    UNIQUE (id, order_id, provider, merchant, environment),
    FOREIGN KEY (order_id, environment) REFERENCES iqra.billing_orders(id, environment)
);
CREATE INDEX billing_attempts_order ON iqra.billing_attempts (order_id);
CREATE INDEX billing_attempts_provider_order ON iqra.billing_attempts (provider, merchant, environment, provider_order_ref);

CREATE TABLE iqra.billing_events (
    id uuid PRIMARY KEY,
    provider text NOT NULL,
    merchant text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('test', 'live')),
    external_event_id text NOT NULL,
    payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
    received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    verified_at timestamptz NOT NULL,
    UNIQUE (provider, merchant, environment, external_event_id),
    UNIQUE (id, provider, merchant, environment)
);

CREATE TABLE iqra.billing_effects (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL,
    attempt_id uuid NOT NULL,
    order_id uuid NOT NULL,
    account_id uuid NOT NULL,
    currency char(3) NOT NULL,
    provider text NOT NULL,
    merchant text NOT NULL,
    environment text NOT NULL,
    provider_effect_ref text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('capture', 'refund', 'dispute', 'reversal', 'failed')),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    occurred_at timestamptz NOT NULL,
    UNIQUE (provider, merchant, environment, kind, provider_effect_ref),
    FOREIGN KEY (event_id, provider, merchant, environment) REFERENCES iqra.billing_events(id, provider, merchant, environment),
    FOREIGN KEY (attempt_id, order_id, provider, merchant, environment)
        REFERENCES iqra.billing_attempts(id, order_id, provider, merchant, environment),
    FOREIGN KEY (order_id, account_id, currency) REFERENCES iqra.billing_orders(id, account_id, currency)
);
CREATE INDEX billing_orders_account ON iqra.billing_orders (account_id, created_at DESC, id);
CREATE INDEX billing_effects_order ON iqra.billing_effects (order_id, occurred_at, id);
GRANT SELECT, INSERT ON iqra.billing_orders, iqra.billing_attempts, iqra.billing_events, iqra.billing_effects TO iqra_app;
--rollback DROP TABLE iqra.billing_effects, iqra.billing_events, iqra.billing_attempts, iqra.billing_orders;
--rollback ALTER TABLE iqra.subscriptions DROP CONSTRAINT subscription_account_unique;
