# Sync v2 S4.2 — backend ReadingPilot contract

- Codex · `codex/sync-v2-s4-backend-contract` · `G:/Projects/iqra-backend-sync-v2-s4-contract`
- [App issue #188](https://github.com/Iqra-platform/Iqra/issues/188) and [approved S4 plan](https://github.com/Iqra-platform/Iqra/blob/develop/docs/design/sync-v2/IMPLEMENTATION.md#s4--retire-isolated-readingpilot-journal-dr-02)
- Backend base `42b0733`. Integration strictly follows S3 deployment, S4 migration bridge deployment and owner acceptance, then deployment of the client contraction candidate. This is a draft only.

## Implementation

Removed runtime journal/bootstrap/checkpoint routes, worker bindings from code and test fixtures, checkpoint jobs, fake journal port and obsolete catalog controls. The Control Plane no longer calls the manual checkpoint endpoint. Preserve existing SQLite journal/checkpoint tables and historical usage fields. Old encrypted checkpoint files and new lightweight position shards remain eligible for optional account-data deletion. The shared canonical JSON helper remains in use for signed settings publication.

The Control object hides the known retired keys on snapshot reads, accepts them in signed revisioned legacy payloads for exact replay compatibility, and saves only current effective keys on the next update. Control Plane settings reads and new publications filter retired keys, while durable pending publications retain their original payload/digest until confirmed. The settings catalog remains authoritative for active editable controls. No database changes or Cloudflare settings/secret deletion have been performed.

## Verification and next gate

Gateway typecheck, ESLint, contract lint, 14 contract tests and full 108 Gateway tests passed. Three relevant files passed again (23 tests) after adding the dormant SQLite/removed-route and position-file deletion regressions. Control Plane PostgreSQL test now exercises legacy stored keys and subsequent confirmed publication. CI must run Control Plane compilation and database tests. Rebase S5/S6 candidates onto this contraction after deployment. Verify live old pilot clients have stopped before merging or deploying. Historical journal data and credentials are retained; any future physical deletion requires owner approval.
