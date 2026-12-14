--liquibase formatted sql

--changeset iqra:005-event-projections dbms:postgresql
-- Gateway messages use account UUID as the generation identity. Delayed deliveries may
-- legitimately contain more than one UUID with the same routing key.
ALTER TABLE iqra.accounts DROP CONSTRAINT accounts_rk_key;
CREATE INDEX accounts_routing_key ON iqra.accounts (rk);
ALTER TABLE iqra.accounts ADD COLUMN identity_observed boolean NOT NULL DEFAULT false;
ALTER TABLE iqra.accounts ADD COLUMN state_event_id text;
ALTER TABLE iqra.governor_daily ADD COLUMN report_event_id text;

-- The replaced unique constraint cannot be restored after a second generation has arrived.
-- Deployment rollback keeps these additive columns and uses the previous binary.
