--liquibase formatted sql

--changeset iqra:012-plan-catalog-publication dbms:postgresql
--preconditions onFail:HALT
--precondition-sql-check expectedResult:0 SELECT count(*) FROM iqra.plans WHERE limits <> '{}'::jsonb
ALTER TABLE iqra.plans ADD COLUMN archived_at timestamptz;
ALTER TABLE iqra.plans ADD CONSTRAINT plans_archived_inactive CHECK (archived_at IS NULL OR NOT active);
GRANT INSERT(code, name, name_ar, name_en), UPDATE(name, name_ar, name_en, active, archived_at) ON iqra.plans TO iqra_app;
--rollback REVOKE INSERT(code, name, name_ar, name_en), UPDATE(name, name_ar, name_en, active, archived_at) ON iqra.plans FROM iqra_app;
--rollback ALTER TABLE iqra.plans DROP CONSTRAINT plans_archived_inactive, DROP COLUMN archived_at;
