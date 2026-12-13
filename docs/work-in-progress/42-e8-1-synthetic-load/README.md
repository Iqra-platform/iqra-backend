# E8.1 Synthetic workload harness

Issue #42 · Codex · `codex/e8-1-synthetic-load` · Effort 5/10 for E8.1

The [verification plan](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E8-verification.md#e81-synthetic-load-harness-and-measurement) permits work on the harness in parallel. This slice simulates deterministic reading changes, checks and ranged downloads against an injected local fixture transport. The report records status counts, consumed bytes and client timings. It carries no live credentials and does not initiate real HTTP connections.

- Exercise two devices per synthetic reader, stable operation IDs on replay, and cursor advancement only after bootstrap and pull.
- Verify the operation counts, inferred bytes, deterministic input and behavior on invalid pagination.
- Live Dev sessions, Worker/DO statistics, Cloudflare analytics and costs depend on the working integrated POC and approval.

Run `node --test test/synthetic-load.test.mjs` for the focused checks. The caller sets the number of readers, checks, position and annotation edits, batch size and transfer size. Each reader has a writer and a pull device. The last append is replayed as an identical body. Download data is consumed as a stream. p50 and p95 describe the injected transport through the end of each response. These fixture measurements cannot estimate hosted capacity or costs.
