--liquibase formatted sql

--changeset iqra:007-support dbms:postgresql
CREATE TABLE iqra.support_tickets (
    id uuid PRIMARY KEY,
    reference bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    kind text NOT NULL CHECK (kind IN ('idea', 'bug')),
    subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 80),
    steps text,
    diagnostics jsonb,
    status text NOT NULL CHECK (status IN ('new', 'in_review', 'needs_details', 'closed')),
    revision bigint NOT NULL CHECK (revision >= 1),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK (kind = 'bug' OR (steps IS NULL AND diagnostics IS NULL))
);
CREATE INDEX support_tickets_account_updated ON iqra.support_tickets(account_id, updated_at DESC, id DESC);
CREATE INDEX support_tickets_updated ON iqra.support_tickets(updated_at DESC, id DESC);
CREATE INDEX support_tickets_status_kind ON iqra.support_tickets(status, kind, updated_at DESC, id DESC);

CREATE TABLE iqra.support_messages (
    id uuid PRIMARY KEY,
    ticket_id uuid NOT NULL REFERENCES iqra.support_tickets(id) ON DELETE CASCADE,
    ordinal bigint NOT NULL,
    author_kind text NOT NULL CHECK (author_kind IN ('reader', 'staff')),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
    created_at timestamptz NOT NULL,
    UNIQUE (ticket_id, ordinal)
);

CREATE TABLE iqra.support_receipts (
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    key text NOT NULL,
    request_hash text NOT NULL,
    ticket_id uuid NOT NULL REFERENCES iqra.support_tickets(id) ON DELETE CASCADE,
    accepted_at timestamptz NOT NULL,
    response jsonb NOT NULL,
    PRIMARY KEY (account_id, key)
);
CREATE INDEX support_receipts_account_at ON iqra.support_receipts(account_id, accepted_at DESC);

CREATE TABLE iqra.support_updates (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES iqra.accounts(id),
    ticket_id uuid NOT NULL REFERENCES iqra.support_tickets(id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    created_at timestamptz NOT NULL,
    ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    read_at timestamptz,
    request_hash text NOT NULL,
    status_after text NOT NULL,
    UNIQUE (ticket_id, revision)
);
CREATE INDEX support_updates_account_at ON iqra.support_updates(account_id, created_at DESC, id DESC);

GRANT SELECT, INSERT ON iqra.support_updates TO iqra_app;
GRANT UPDATE (read_at) ON iqra.support_updates TO iqra_app;
GRANT USAGE ON SEQUENCE iqra.support_updates_ordinal_seq TO iqra_app;
CREATE INDEX support_updates_unread ON iqra.support_updates(account_id) WHERE read_at IS NULL;
CREATE INDEX support_updates_ordinal ON iqra.support_updates(account_id, ordinal);
GRANT SELECT, INSERT, UPDATE, DELETE ON iqra.support_tickets TO iqra_app;
GRANT USAGE ON SEQUENCE iqra.support_tickets_reference_seq TO iqra_app;
GRANT SELECT, INSERT ON iqra.support_messages TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.support_receipts TO iqra_app;
--rollback DROP TABLE iqra.support_updates;
--rollback DROP TABLE iqra.support_receipts;
--rollback DROP TABLE iqra.support_messages;
--rollback DROP TABLE iqra.support_tickets;
