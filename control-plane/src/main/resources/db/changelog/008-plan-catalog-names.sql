--liquibase formatted sql

--changeset iqra:008-plan-catalog-names dbms:postgresql
ALTER TABLE iqra.plans ADD COLUMN name_ar text CHECK (btrim(name_ar) = name_ar AND char_length(name_ar) BETWEEN 1 AND 40);
ALTER TABLE iqra.plans ADD COLUMN name_en text CHECK (btrim(name_en) = name_en AND char_length(name_en) BETWEEN 1 AND 40);
UPDATE iqra.plans SET name_ar = 'المجانية', name_en = 'Free' WHERE code = 'free';
UPDATE iqra.plans SET name_ar = 'المشتركون', name_en = 'Subscriber' WHERE code = 'subscriber';
--rollback ALTER TABLE iqra.plans DROP COLUMN name_en, DROP COLUMN name_ar;
