# E0.3 Ledger ports and contract suite

[Issue #5](https://github.com/Iqra-platform/iqra-backend/issues/5). Codex, branch `codex/e0-3-ledger-contract`. Effort 6/10. Started from E0.2 at `9adb59d`.

The [state-store contract](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/state-store-contract.md) defines the port boundaries. The [reading-change amendment](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/reading-changes.md) supplies journal, snapshot and checkpoint behavior. Core types reuse E0.2 declarations for HTTP payloads and queue events.

## Run and extend the suite

```sh
npm ci
npm run lint
npm run typecheck
npm test
```

`gateway/test/contract/ledger.contract.ts` registers behavior tests with a factory. To reuse the suite for an adapter, supply a fresh reader store and synthetic clock, queue, and switch controls for each case. Append used by the contract suite receives operations after schema validation. Gateway HTTP validation remains an integration responsibility.

The fake has a per-reader in-memory store and synthetic IDs, credentials, cursors and outage controls. It retains deduplication and reservations for the life of the test store. Its checkpoint job captures and publishes a revision in memory. E2 and E3 own persistence, restart recovery, real encryption, signed cursors, pruning, suppression of legacy writes and Drive files. The fake uses UTC cutoff hours and immediate synthetic scheduling so the contract can exercise races deterministically. Per-reader jitter and backup retry policy remain E3 work.

M0 should confirm the repository transaction boundary, reader record and cursor rules, and checkpoint versioning. Existing app design PR #125 is the review reference.
