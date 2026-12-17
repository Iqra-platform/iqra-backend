--liquibase formatted sql

--changeset iqra:011-campaign-delivery dbms:postgresql
CREATE TABLE iqra.notification_preferences (
    account_id uuid PRIMARY KEY REFERENCES iqra.accounts(id),
    news_enabled boolean NOT NULL,
    locale text NOT NULL CHECK (locale IN ('ar', 'en')),
    revision bigint NOT NULL CHECK (revision BETWEEN 2 AND 9007199254740991)
);
CREATE TABLE iqra.campaign_previews (
    id uuid PRIMARY KEY,
    campaign_id uuid NOT NULL UNIQUE REFERENCES iqra.campaign_drafts(id),
    revision bigint NOT NULL,
    actor text NOT NULL,
    cutoff timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX campaign_previews_expiry ON iqra.campaign_previews(expires_at, id);
CREATE TABLE iqra.campaign_preview_accounts (
    preview_id uuid NOT NULL REFERENCES iqra.campaign_previews(id) ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    PRIMARY KEY (preview_id, account_id)
);
CREATE INDEX campaign_preview_accounts_account ON iqra.campaign_preview_accounts(account_id);
CREATE TABLE iqra.campaign_dispatches (
    campaign_id uuid PRIMARY KEY REFERENCES iqra.campaign_drafts(id),
    confirmation uuid NOT NULL UNIQUE,
    revision bigint NOT NULL,
    actor text NOT NULL,
    confirm_all boolean NOT NULL,
    delivered_accounts integer NOT NULL CHECK (delivered_accounts BETWEEN 0 AND 200),
    sent_at timestamptz NOT NULL
);
CREATE TABLE iqra.campaign_inbox (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    campaign_id uuid NOT NULL REFERENCES iqra.campaign_dispatches(campaign_id),
    ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    created_at timestamptz NOT NULL,
    read_at timestamptz,
    UNIQUE (campaign_id, account_id)
);
CREATE INDEX campaign_inbox_account_at ON iqra.campaign_inbox(account_id, created_at DESC, id DESC);
CREATE INDEX campaign_inbox_account_ordinal ON iqra.campaign_inbox(account_id, ordinal);
CREATE INDEX campaign_inbox_unread ON iqra.campaign_inbox(account_id) WHERE read_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON iqra.notification_preferences TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.campaign_previews, iqra.campaign_preview_accounts TO iqra_app;
GRANT SELECT, INSERT ON iqra.campaign_dispatches TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.campaign_inbox TO iqra_app;
GRANT UPDATE (read_at) ON iqra.campaign_inbox TO iqra_app;
GRANT USAGE ON SEQUENCE iqra.campaign_inbox_ordinal_seq TO iqra_app;
--rollback DROP TABLE iqra.campaign_inbox;
--rollback DROP TABLE iqra.campaign_dispatches;
--rollback DROP TABLE iqra.campaign_preview_accounts;
--rollback DROP TABLE iqra.campaign_previews;
--rollback DROP TABLE iqra.notification_preferences;
