--liquibase formatted sql
--changeset iqra:016-foreground-activity dbms:postgresql
ALTER TABLE iqra.reader_usage_daily ADD COLUMN activity jsonb, ADD COLUMN sync_activity jsonb;
ALTER TABLE iqra.accounts ADD COLUMN last_country char(2),
    ADD COLUMN country_observed_on date,
    ADD CONSTRAINT account_country_shape CHECK (last_country IS NULL OR last_country ~ '^[A-Z]{2}$');
--rollback ALTER TABLE iqra.accounts DROP CONSTRAINT account_country_shape, DROP COLUMN country_observed_on, DROP COLUMN last_country;
--rollback ALTER TABLE iqra.reader_usage_daily DROP COLUMN activity, DROP COLUMN sync_activity;
