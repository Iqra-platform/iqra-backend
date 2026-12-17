# E6.2 Gateway event ingest

Issue [#48](https://github.com/Iqra-platform/iqra-backend/issues/48) · Codex · `codex/e6-2-control-plane-ingest` · Effort 5/10

Based on the signed HTTP boundary in [#41](https://github.com/Iqra-platform/iqra-backend/pull/41). Follow the [E6.2 contract](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E6-control-plane.md#e62-ingest-endpoint-and-the-queue-consumer).

1. Bundle the canonical event schemas in the service, validate the batch shape, and classify each message by its schema. Diagnostics can persist the index, a validated event ID, known kind and fixed reason code.
2. Persist valid sibling messages and the redacted diagnostics in a PostgreSQL transaction. Verify deduplication across retries, reordering and account retirement. Invalid events return only their indices and a stable error shape.
3. Verify the gateway consumer accepts and retries the correct messages with synthetic data. Keep the live Queue and database disconnected while running these checks.

The service profile registers `POST /internal/ingest`. The JSON schemas are packaged from the contracts workspace. Invalid messages store bounded metadata and return their sorted zero-based indices. Valid siblings commit with the diagnostics. A database failure rolls back the batch and returns a retryable response.

`processed_events` claims every accepted event ID. Usage additionally claims its global ID in the daily registry. Daily and Governor snapshots keep the newest event for their key. The account UUID is the projection identity. An early report creates a stub, and a late create fills identity fields once. An account deletion clears identifying fields and removes per-reader usage. Events for a tombstoned UUID cannot restore the account or affect a later UUID.

Verify with `./gradlew test` in `control-plane/`. The embedded HTTP listener runs with the environment values for a synthetic PostgreSQL app login. The fixture checks invalid siblings, replay, out-of-order creation and state, and account isolation. A missing partition fixture checks transactional rollback and replay after the migration identity creates the partition.

The current event schemas do not carry a subject hash for abuse markers. Marker enforcement and retention remain in E6.5. The signed expected-account ID for outbound reader commands remains in [#31](https://github.com/Iqra-platform/iqra-backend/issues/31). Live Queue wiring, provider deployment and billing remain separate approval steps.
