--liquibase formatted sql
--changeset iqra:014-settled-threshold-measurements dbms:postgresql
ALTER TABLE iqra.reader_usage_daily ADD COLUMN measurements jsonb;
--rollback ALTER TABLE iqra.reader_usage_daily DROP COLUMN measurements;
