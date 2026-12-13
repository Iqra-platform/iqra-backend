# E2.5 Governor shards

Issue #29 · Codex · `codex/e2-5-governor` · Effort 5/10

Owner approved the [E2.5 design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E2-ledger.md#e25-governor-shards).

- Implement the SQLite shard, isolate accounting and admission policy.
- Test thresholds, restart, Google quota responses and daily event retries locally in workerd.
- Require healthy CI before merging. Dev quota configuration and deployment require approval.

The Gateway uses 16 stable shards, each with an equal share of the configured project limits. `GOVERNOR_DRIVE_UNITS_PER_MINUTE` and `GOVERNOR_EGRESS_BYTES_PER_DAY` fall back to the values in the approved design. This is approximate under uneven traffic and isolates can lose an unreported sample. The `Control` limits determine the thresholds and flush interval. The durable daily row stores drive units, egress bytes, peak minute usage and minutes at each pressure level.

Dev config declares a 00:05 UTC cron. When `CP_INBOX` is bound, all shards emit `governor.daily`, including zero-use shards. A failed send keeps the event ID for the next cron invocation. For synchronous request admission, future sync and transfer handlers call `GovernorMiddleware.admit` before Drive and record actual units and egress afterwards, including the provider status and reason. Low-traffic handlers use an execution-context task to run `flushAfterInterval`. E3/E4 supply those request handlers.

Status · implementation and workerd verification. Dev remains pending.

