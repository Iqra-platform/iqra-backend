# Control-plane schema

This is the E0.4 PostgreSQL 16 baseline. The [control-plane data model](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/README.md#data-model) and [analytics data model](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/usage-analytics.md#data-model-postgres-liquibase) describe the product behavior.

## Apply the migrations

1. Run `db/changelog/bootstrap.sql` once per database with an authorized database administrator. Use a direct PostgreSQL connection and the public schema for bootstrap migration history. The changesets create the `NOLOGIN` group roles and the `iqra` and `iqra_migrations` schemas owned by `iqra_migrator`. Existing elevated or login roles with the reserved names cause bootstrap to fail.
2. Provision separate login identities in the approved environment. The migration job must be able to assume `iqra_migrator` and keep that effective role for the connection. Grant the application login membership in `iqra_app` only. Keep login credentials outside the repository.
3. From a separate migration job, run `db/changelog/db.changelog-master.yaml` with a direct connection, default schema `iqra`, and Liquibase history schema `iqra_migrations`. Use the included relative paths and the same changelog path on subsequent runs. The precondition checks PostgreSQL and the effective migration role. Apply schema changes before a new service revision starts taking traffic.

The application role can select and append audit rows. To record a failed action, append a separate outcome row linked by the action's application identifier. Audit retention runs with a dedicated maintenance identity. The app's role cannot change administrator membership or manage partitions.

Use expand → migrate → contract for later changes. Database role bootstrap retains cluster-wide roles on rollback because other databases may share them. Seeded partitions are removed when rolling back the baseline analytics table, and all data in those partitions is lost. Use baseline rollback only for disposable environments. Review later rollbacks independently.

## Usage partitions and event IDs

The parent table routes UTC dates to monthly partitions. The baseline creates the current, previous three and next month. The migration or maintenance job should call `SELECT iqra.ensure_reader_usage_daily_partition(date '2027-01-01');` for a future month before accepting usage records for it. The app lacks permission to run the helper. There is no default partition, so an unprepared month fails visibly.

A PostgreSQL partitioned table cannot have a unique key on event ID alone. The unpartitioned `reader_usage_daily_event_ids` table enforces global ID uniqueness. Ingestion must claim `(event_id, account_id, day)` and insert its daily row in one transaction. The composite foreign key rejects reuse on another day or for another reader. `processed_events` handles other event kinds. A daily retention job should remove registry claims for expired months as part of partition cleanup. E6.2 applies account tombstones and clears email and per-reader usage. The account UUID identifies a generation. Multiple generations can share one routing key. Use account UUID for projections and commands. The runtime treats tombstones as final for that UUID.

Dead-letter rows hold bounded diagnostic metadata, such as the message index and reason code. The schema does not store the invalid event body. Market-specific subscription statuses and the operational retention job remain future service work.

## Test on PostgreSQL

Run `./gradlew test` from `control-plane/` with Docker running. On Windows use `.\gradlew.bat test`. The PostgreSQL 16 integration tests apply the changelogs, run them again, exercise constraints and routing, and verify privileges as the application role. CI publishes a schema-only `pg_dump` as the `postgres-schema` artifact for review. If the harness is skipped, the artifact step fails.
