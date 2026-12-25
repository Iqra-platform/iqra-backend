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

GRANT SELECT, INSERT, UPDATE, DELETE ON iqra.admin_settings_profiles TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.provider_capacity_snapshots TO iqra_app;

--rollback DROP TABLE iqra.provider_capacity_snapshots;
--rollback DROP TABLE iqra.admin_settings_profiles;
--rollback ALTER TABLE iqra.admin_users DROP COLUMN IF EXISTS last_active_at;
--rollback ALTER TABLE iqra.admin_users DROP CONSTRAINT IF EXISTS admin_users_role_check;
--rollback ALTER TABLE iqra.admin_users ADD CONSTRAINT admin_users_role_check CHECK (role IN ('owner', 'support'));

--changeset iqra:017-admin-team-helpers splitStatements:false dbms:postgresql
CREATE FUNCTION iqra.admin_touch_last_active(p_email text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
BEGIN
    UPDATE iqra.admin_users SET last_active_at = CURRENT_TIMESTAMP WHERE email = p_email;
END;
$fn$;

CREATE FUNCTION iqra.admin_invite_staff(p_email text, p_role text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
BEGIN
    IF p_role IS NULL OR p_role NOT IN ('support', 'viewer') THEN
        RAISE EXCEPTION 'invalid_staff_role' USING ERRCODE = '23514';
    END IF;
    INSERT INTO iqra.admin_users(email, role) VALUES (p_email, p_role)
    ON CONFLICT (email) DO NOTHING;
    RETURN FOUND;
END;
$fn$;

CREATE FUNCTION iqra.admin_set_staff_role(p_email text, p_role text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
    v_prev text;
BEGIN
    IF p_role IS NULL OR p_role NOT IN ('support', 'viewer') THEN
        RAISE EXCEPTION 'invalid_staff_role' USING ERRCODE = '23514';
    END IF;
    SELECT role INTO v_prev FROM iqra.admin_users WHERE email = p_email;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF v_prev = 'owner' THEN
        RAISE EXCEPTION 'cannot_modify_owner' USING ERRCODE = '42501';
    END IF;
    UPDATE iqra.admin_users SET role = p_role WHERE email = p_email;
    RETURN v_prev;
END;
$fn$;

CREATE FUNCTION iqra.admin_remove_staff(p_email text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
    v_prev text;
BEGIN
    SELECT role INTO v_prev FROM iqra.admin_users WHERE email = p_email;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF v_prev = 'owner' THEN
        RAISE EXCEPTION 'cannot_remove_owner' USING ERRCODE = '42501';
    END IF;
    DELETE FROM iqra.admin_users WHERE email = p_email;
    RETURN v_prev;
END;
$fn$;

REVOKE ALL ON FUNCTION iqra.admin_touch_last_active(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION iqra.admin_invite_staff(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION iqra.admin_set_staff_role(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION iqra.admin_remove_staff(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION iqra.admin_touch_last_active(text) TO iqra_app;
GRANT EXECUTE ON FUNCTION iqra.admin_invite_staff(text, text) TO iqra_app;
GRANT EXECUTE ON FUNCTION iqra.admin_set_staff_role(text, text) TO iqra_app;
GRANT EXECUTE ON FUNCTION iqra.admin_remove_staff(text) TO iqra_app;

--rollback DROP FUNCTION IF EXISTS iqra.admin_remove_staff(text);
--rollback DROP FUNCTION IF EXISTS iqra.admin_set_staff_role(text, text);
--rollback DROP FUNCTION IF EXISTS iqra.admin_invite_staff(text, text);
--rollback DROP FUNCTION IF EXISTS iqra.admin_touch_last_active(text);
