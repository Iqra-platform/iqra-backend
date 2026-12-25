--liquibase formatted sql

--changeset iqra:017-admin-phase2 dbms:postgresql
ALTER TABLE iqra.admin_users DROP CONSTRAINT IF EXISTS admin_users_role_check;
ALTER TABLE iqra.admin_users
    ADD CONSTRAINT admin_users_role_check CHECK (role IN ('owner', 'support', 'viewer'));
ALTER TABLE iqra.admin_users
    ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

CREATE TABLE iqra.admin_settings_profiles (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{2,64}$'),
    name_en text NOT NULL CHECK (btrim(name_en) <> '' AND char_length(name_en) <= 100),
    name_ar text NOT NULL CHECK (btrim(name_ar) <> '' AND char_length(name_ar) <= 100),
    description_en text NOT NULL DEFAULT '' CHECK (char_length(description_en) <= 500),
    description_ar text NOT NULL DEFAULT '' CHECK (char_length(description_ar) <= 500),
    plan_overrides jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(plan_overrides) = 'object'),
    switches jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(switches) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by text NOT NULL
);

CREATE TABLE iqra.provider_capacity_snapshots (
    id uuid PRIMARY KEY,
    generated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    created_by text NOT NULL
);
CREATE INDEX provider_capacity_snapshots_generated ON iqra.provider_capacity_snapshots (generated_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON iqra.admin_users TO iqra_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON iqra.admin_settings_profiles TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.provider_capacity_snapshots TO iqra_app;

--rollback DROP TABLE iqra.provider_capacity_snapshots;
--rollback DROP TABLE iqra.admin_settings_profiles;
--rollback REVOKE INSERT, UPDATE, DELETE ON iqra.admin_users FROM iqra_app;
--rollback ALTER TABLE iqra.admin_users DROP COLUMN IF EXISTS last_active_at;
--rollback ALTER TABLE iqra.admin_users DROP CONSTRAINT IF EXISTS admin_users_role_check;
--rollback ALTER TABLE iqra.admin_users ADD CONSTRAINT admin_users_role_check CHECK (role IN ('owner', 'support'));
