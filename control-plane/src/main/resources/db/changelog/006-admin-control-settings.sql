--liquibase formatted sql

--changeset iqra:006-admin-control-settings dbms:postgresql
CREATE TABLE iqra.admin_control_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    applied jsonb NOT NULL DEFAULT '{"switches":{},"limits":{"free":{},"subscriber":{}}}'
        CHECK (jsonb_typeof(applied) = 'object'),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0 AND revision <= 9007199254740991),
    pending jsonb CHECK (pending IS NULL OR jsonb_typeof(pending) = 'object')
);
INSERT INTO iqra.admin_control_settings (id) VALUES (true);
GRANT SELECT, UPDATE ON iqra.admin_control_settings TO iqra_app;

--rollback DROP TABLE iqra.admin_control_settings;
