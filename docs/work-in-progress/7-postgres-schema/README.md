# E0.4 Control-plane PostgreSQL schema

[Issue #7](https://github.com/Iqra-platform/iqra-backend/issues/7). Codex, branch `codex/e0-4-postgres-schema`. Effort 4/10. Started from `a97616c`.

- Bootstrap `iqra_app` and `iqra_migrator`, with separate application and Liquibase schemas.
- Apply versioned Liquibase migrations for the control plane and analytics, including monthly daily-usage partitions.
- Verify on PostgreSQL 16. Check fresh application and rerun, constraints and cross-partition idempotency, real write routing, and append-only audit privileges.
- Compare the CI schema-only dump with the [control-plane data model](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/README.md#data-model) and [planned analytics](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/usage-analytics.md#data-model-postgres-liquibase).

[Migrations and operational notes](../../../control-plane/src/main/resources/db/changelog/README.md) explain the event registry, role separation, UTC partition maintenance and the decision to store only diagnostics in dead letters. Review these persistence choices at M0.
