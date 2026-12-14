--liquibase formatted sql

--changeset iqra:009-campaign-drafts dbms:postgresql
CREATE TABLE iqra.campaign_drafts (
    id uuid PRIMARY KEY,
    created_by text NOT NULL,
    create_key text NOT NULL,
    create_hash text NOT NULL,
    title_ar text NOT NULL CHECK (char_length(title_ar) BETWEEN 1 AND 60),
    body_ar text NOT NULL CHECK (char_length(body_ar) BETWEEN 1 AND 240),
    title_en text NOT NULL CHECK (char_length(title_en) BETWEEN 1 AND 60),
    body_en text NOT NULL CHECK (char_length(body_en) BETWEEN 1 AND 240),
    channel text NOT NULL CHECK (channel IN ('in_app', 'push', 'both')),
    plan_code text REFERENCES iqra.plans(code),
    account_age text NOT NULL CHECK (account_age IN ('all', 'under_7_days', 'days_7_to_29', 'at_least_30_days')),
    destination text NOT NULL CHECK (destination IN ('library', 'badges', 'support')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (created_by, create_key)
);
CREATE INDEX campaign_drafts_recent ON iqra.campaign_drafts(updated_at DESC, id DESC);
CREATE INDEX campaign_drafts_plan ON iqra.campaign_drafts(plan_code) WHERE plan_code IS NOT NULL;
GRANT SELECT, INSERT, UPDATE ON iqra.campaign_drafts TO iqra_app;
--rollback DROP TABLE iqra.campaign_drafts;
