--liquibase formatted sql
--changeset iqra:015-admin-account-access dbms:postgresql
CREATE TABLE iqra.admin_account_access (
    account_id uuid PRIMARY KEY REFERENCES iqra.accounts(id),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    operation_id uuid NOT NULL UNIQUE,
    blocked boolean NOT NULL,
    confirmed boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT, INSERT, UPDATE ON iqra.admin_account_access TO iqra_app;
--rollback DROP TABLE iqra.admin_account_access;
