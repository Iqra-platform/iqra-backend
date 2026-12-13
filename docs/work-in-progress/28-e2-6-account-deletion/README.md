# E2.6 Account deletion and reader administration

Issue #28 · Codex · `codex/e2-6-account-deletion` · Effort 4/10

Owner approved the [E2.6 design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E2-ledger.md#e26-account-deletion-and-admin-commands-gateway-side).

- Persist deletion progress, revoke sessions immediately, allow retries from SQLite, and erase after the event is accepted.
- Restrict the optional wipe to known Iqra sync shards in appDataFolder. Preserve books, device data and unrelated application files. E3.2 must add its manifest and checkpoint formats to deletion on the same change that introduces them.
- Validate signed plan, limits, state, revoke, summary and export against the existing Gateway internal contract.
- Use synthetic data and provider fakes on workerd. Deployments and live destructive tests require separate approval.

The existing Ledger alarm schedules `deletion_job.next_at` alongside the ordinary outbox wake. The job moves from optional `wipe` to `revoke`, `event` and `erase`. Provider and queue failures preserve the corresponding stage and retry time. The alarm stops staging daily reports once deletion begins. It sends older pending events before the deletion event. Queue acceptance and the later SQLite wipe are distinct steps. PostgreSQL anonymization and defense against reordered events belong to E6.2/E6.5.

The `blocked_grant_revocation` table independently preserves administrative grant revocation until Google acknowledges it. `admin_deliveries` tracks signed write replays for the HMAC validity window. The signed export includes encrypted grants and session hashes per the contract. It is sensitive and carries a no-store response. The existing account UUID protects sessions across deletion and recreation. The signed expected UUID fence for delayed Control Plane commands needs approval before E6 integration.

The public deletion endpoint requires the CP queue binding and a valid app-data grant when a wipe is requested. Dev rollout also requires live acceptance using synthetic Google data under Cloudflare Access.

