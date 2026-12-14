--liquibase formatted sql

--changeset iqra:010-support-policy dbms:postgresql
CREATE TABLE iqra.support_policy (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
    cooldown_seconds integer,
    per_hour integer,
    per_day integer,
    CHECK ((revision = 0 AND cooldown_seconds IS NULL AND per_hour IS NULL AND per_day IS NULL)
        OR (revision > 0 AND cooldown_seconds IS NOT NULL AND per_hour IS NOT NULL AND per_day IS NOT NULL
            AND cooldown_seconds BETWEEN 10 AND 3600 AND per_hour BETWEEN 1 AND 60 AND per_day BETWEEN per_hour AND 200))
);
INSERT INTO iqra.support_policy (id) VALUES (true);
GRANT SELECT, UPDATE ON iqra.support_policy TO iqra_app;

--rollback DROP TABLE iqra.support_policy;
