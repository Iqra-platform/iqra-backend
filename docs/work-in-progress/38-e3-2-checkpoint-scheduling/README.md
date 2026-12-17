# E3.2 Daily checkpoint scheduling

Issue #38 · Codex · `codex/e3-2-checkpoint-scheduling` · Effort 7/10 for E3.2

This isolated slice follows the [checkpoint scheduling design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/reading-changes.md#daily-checkpoint-and-recovery).

- Persist when a dirty reader becomes due. Keep idle readers idle. Use the configured UTC hour and deterministic jitter.
- Capture one cutoff revision and previous manifest. Preserve the job identity and cutoff across retries and Durable Object eviction.
- Accept completion only for the claimed account generation, job and revision. A racing edit stays dirty. A deletion stops scheduling and invalidates outstanding publication.
- Verify SQLite state with synthetic clocks and manifest pointers. E3.1 activation, Drive's immutable file format, publication under the existing Reader Ledger alarm, orphan cleanup and retention pruning remain pending. This module does not make provider requests or update deployed schema.

The checkpoint job saves the next wake, pinned target revision, previously committed manifest, failures and the last completion. Failed work keeps its original target and retries with a configurable cap. A successful job schedules a later UTC day if its cutoff has already been overtaken. Tests use a synthetic head and check restart, wrong-revision completion, duplicate acknowledgement, deletion, idle readers and UTC day boundaries.

A local integration test uses the existing FakeLedger and FakeDrive against the SQLite scheduler. A failed publication keeps the previous manifest usable. Retrying after eviction publishes the pinned revision, then a fresh device fixture restores it and pulls the racing edit once. The synthetic manifest fixture leaves the production Drive format and recovery policy open.

The server policy accepts `readingSync.checkpointIntervalDays` through existing per-plan Control limits. It defaults to 1 UTC day and accepts integers from 1 to 7. A reader's first dirty checkpoint uses the next configured hour. Subsequent schedules use the configured interval from the last successful UTC day. A pending wake or pinned retry keeps its due time. An updated value applies when the next wake is calculated. This setting leaves device-to-Gateway sync and journal coverage requirements in place.

The approved dashboard scope includes page settle, annotation undo, active and idle polls, batch bounds, backup cadence and spread, retry and retention limits, usage limits and feature switches. The signed Control contract validates the new cadence and file-size settings. The dashboard, its audit and rollback UI, and production alarm wiring remain integration work.

The single-file publisher requests records at the pinned cutoff, seals them through an injected codec and writes one immutable file. It can recover the same job's file after an uncertain upload. Successful publication returns its file ID without deleting the previous checkpoint. The signed Control policy also declares `readingSync.checkpointMaxBytes` (4 MiB by default) for the bounded file codec. The live adapter must pass this value and account for the additional Drive lookup before upload. The optional account-data wipe recognizes checkpoint files. Live publication, real content-key wiring and cleanup of obsolete successful backups remain pending.

The shared Ledger alarm now accepts a checkpoint runner, includes its wake time in the existing alarm schedule, and skips it during deletion. The workerd integration test writes both settings through the signed Control route, runs the actual scheduler and Google HTTP adapter with a fake transport, and verifies that a lost upload response leaves the previous pointer unchanged. It then verifies recovery of the same upload, correct revision publication and rescheduling. The production Reader Ledger still needs the E3.1 snapshot source, content keys and the scoped Drive credential wired before supplying this runner in Dev. No provider request is made by this fixture.
