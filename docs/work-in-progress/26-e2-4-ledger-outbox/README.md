# E2.4 Ledger alarm and outbox

[Issue #26](https://github.com/Iqra-platform/iqra-backend/issues/26). Implementer Codex. Branch `codex/e2-4-ledger-outbox`. Owner approved local implementation and SQLite verification.

## Delivery

The Reader Ledger uses one Durable Object alarm when `CP_INBOX` is bound. The wake-up is committed in the same SQLite storage transaction as the work it protects. The earliest pending event, UTC report window, protection expiry, override expiry or cleanup deadline determines the alarm. A ledger with no work has no pending alarm. An existing ledger gets its first scheduling calculation when it next opens with the binding.

Each closed UTC usage day becomes eligible at 00:05 UTC plus a deterministic per-reader jitter of 0–180 minutes. The first free request in a new day is durable. The alarm flushes the remaining buffered free counts before building the report. Historical seed-only rows already represent past Control Plane reports, so they are not published again. A report carries the reader plan read at staging, counters, highest threshold per key and limit hits.

`daily_outbox` maps a day to its immutable `outbox` event ID. A rejected send keeps the payload and retries after 1, 2, 4 minutes and so on, capped at 60. The Ledger sets `usage_day.reported_at` and removes the outbox row only after Queue acknowledgement. A crash after Queue acceptance can redeliver the same event ID so the ingest service can deduplicate it. Each producer batch is limited to 100 messages and stays below the Queue byte limit for normal event payloads.

## Forwarding and cleanup

[The consumer entry point](../../../gateway/src/adapters/cloudflare/queue/consumer.ts) sends a signed `POST /internal/ingest` to `CP_INGEST_ORIGIN` using `CP_HMAC_KEY_v1`. It acknowledges a complete ingest response, including duplicates. For the contract's partial 400 response it acknowledges valid siblings and retries invalid indices. Other failures leave the batch eligible for Queue retry and eventual dead-letter handling.

The alarm expires timed protection and overrides, prunes old reported days and inactive sessions, and removes an idle Google grant after 180 days. Shard orphan deletion needs file ownership data from the sync implementation. The real Spring ingest endpoint and its PostgreSQL idempotency are part of E6.2. Configuration, consumer deployment, and creation or binding of `cp-inbox` and its dead-letter queue require separate owner approval.

## Verification

Workerd tests use real SQLite, a fake clock and a local EventSink. They simulate a three-hour queue outage with evictions, verify rollback of alarm scheduling, and test a failure after Queue acceptance. Stub HTTP tests verify the signature, incomplete acknowledgement, duplicate counts and partial ingest. No real Queue or Control Plane is required.
