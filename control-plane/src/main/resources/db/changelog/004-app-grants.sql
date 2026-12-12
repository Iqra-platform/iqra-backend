--liquibase formatted sql

--changeset iqra:004-app-grants dbms:postgresql
GRANT USAGE ON SCHEMA iqra TO iqra_app;

GRANT SELECT ON iqra.plans, iqra.admin_users TO iqra_app;
GRANT SELECT, INSERT, UPDATE ON iqra.accounts TO iqra_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
    iqra.subscriptions, iqra.abuse_cases, iqra.abuse_markers, iqra.processed_events,
    iqra.reader_usage_daily_event_ids, iqra.reader_usage_daily, iqra.reader_usage_monthly,
    iqra.usage_threshold_events, iqra.usage_rollup, iqra.limit_rollup, iqra.cost_rates,
    iqra.governor_daily
TO iqra_app;
GRANT SELECT, INSERT, DELETE ON iqra.ingest_dead_letters TO iqra_app;
GRANT SELECT, INSERT ON iqra.audit_log TO iqra_app;

--rollback REVOKE ALL ON ALL TABLES IN SCHEMA iqra FROM iqra_app;
--rollback REVOKE USAGE ON SCHEMA iqra FROM iqra_app;
