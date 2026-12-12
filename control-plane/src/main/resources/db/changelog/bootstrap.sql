--liquibase formatted sql

--changeset iqra:bootstrap-roles splitStatements:false dbms:postgresql
DO $roles$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iqra_app') THEN
        CREATE ROLE iqra_app NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iqra_migrator') THEN
        CREATE ROLE iqra_migrator NOLOGIN;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname IN ('iqra_app', 'iqra_migrator')
            AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)
    ) OR pg_has_role('iqra_app', 'iqra_migrator', 'MEMBER') THEN
        RAISE EXCEPTION 'Iqra requires separate, unprivileged NOLOGIN group roles';
    END IF;
END
$roles$;
--rollback not required

--changeset iqra:bootstrap-schemas dbms:postgresql
CREATE SCHEMA iqra AUTHORIZATION iqra_migrator;
CREATE SCHEMA iqra_migrations AUTHORIZATION iqra_migrator;
--rollback DROP SCHEMA iqra_migrations;
--rollback DROP SCHEMA iqra;
