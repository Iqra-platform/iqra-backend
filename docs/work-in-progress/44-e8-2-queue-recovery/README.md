# E8.2 Queue retries and recovery limits

Issue #44 · Codex · `codex/e8-2-queue-recovery` · Effort 5/10 for E8.2

This slice exercises the independent local part of [E8.2](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E8-verification.md#e82-failure-injection-suite).

| Evidence | Verified locally | Still open |
| --- | --- | --- |
| Control Plane unavailable for six simulated hours | The [consumer test](../../../gateway/test/queue-delivery.test.ts) drives delayed redelivery, verifies fresh signatures and unchanged events, and checks that the consumer waits for a complete acknowledgement. A synthetic receiver deduplicates after a lost response. | Actual Cloudflare delivery, retries and dead-letter behavior, real PostgreSQL deduplication, and recovery across the full deployed path. |
| Queue rejects sends for three simulated hours | The [existing Ledger alarm tests](../../../gateway/test/ledger-alarm.test.ts) cover SQLite outbox persistence, capped backoff, eviction and delivery with stable IDs. | End-to-end alarm, Queue and Control Plane recovery on Dev. |
| Checkpoint interrupted and retried | The [checkpoint integration fixture](https://github.com/Iqra-platform/iqra-backend/pull/39) preserves the previous copy, restores the published revision and replays newer changes from an available journal. | Recovery of acknowledged changes after permanent Ledger loss before the next Drive publication, checkpoint-format compatibility, and behavior when a provider outage outlasts retention. |

## Integration gates in dependency order

1. **Content keys, independent recovery and legacy writer cutover.** Agree how to restore encrypted content and fence the old writer. These decisions unlock the authenticated E3.1 path and the two-device POC. Cross-device sync on Dev, mixed-version fencing and survival of a permanent Ledger loss before a checkpoint still need verification.
2. **Drive checkpoint format and rollback compatibility.** Agree how the manifest and staged files work with existing backups. This unlocks E3.2 publication and the restore drill. Live partial-publish recovery, orphan cleanup and safe pruning under prolonged outages remain unverified.
3. **Protected Dev wiring.** Approve the Worker/Queue bindings, authorized Drive download path and Control Plane receiver in a synthetic Dev environment. This unlocks provider-backed transfer and Queue tests. The local fixtures cannot establish real retry timing, dead-letter limits or usage costs.
4. **Account generation and live deletion.** Keep [#31](https://github.com/Iqra-platform/iqra-backend/issues/31) and the Dev deletion test gated. Stale commands sent after recreation and real provider revocation/erasure still need end-to-end verification. The local Queue test does not change the command contract.
