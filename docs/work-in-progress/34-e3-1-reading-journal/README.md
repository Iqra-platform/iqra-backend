# E3.1 Reading journal

Issue #34 · Codex · `codex/e3-1-reading-journal` · Effort 7/10

Build the isolated journal foundation under the approved [reading change design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/reading-changes.md). The acceptance checks in this slice use synthetic accounts and data.

- Validate the existing PDF and EPUB operations. Reject malformed batches before changing storage.
- Prove SQLite appends are atomic and duplicate-safe. Reuse the existing reading comparison and prove losing offline updates do not replace current records.
- Pin bounded pull and bootstrap pages to a generation and revision. Prove expiry and cross-reader cursor failure.
- Keep this repository behind a codec interface and test it with synthetic encrypted records. Public activation needs the owner-reviewed content keys and recovery, legacy Drive writer cutover, and authentication integration. The one-second client dispatch target remains part of E5.3.
- Checkpoint publication joins the existing Reader Ledger alarm in E3.2. This branch and its draft PR stay unmerged.

`sync_state` tracks the generation, head and oldest valid cursor. `change_log` stores the encrypted records, deduplication fingerprints, revisions and winner history. `sync_records` points to each current winner without storing a second ciphertext. `sync_admission` tracks new operations per UTC day and current minute. Compare the cost of the winner index and admission write in E8. Pruning must preserve the winner for any supported snapshot revision and keep uncheckpointed changes and deduplication coverage.

The workerd tests use the actual SQLite runtime with fake keys and data. They exercise PDF/EPUB shape and byte bounds, ciphertext-only records, idempotency after eviction, transaction rollback, concurrent writes, out-of-order edits, pinned snapshots and pull pages, tombstones and cursor expiry. The codec and cursor state are internal seams. Authenticated wire cursors, real content keys, clock-skew policy, Drive adoption, client compatibility and writer fencing remain integration work. No Gateway routes or deployed migrations are registered by this slice.

`readCheckpoint(generation, revision, maxBytes)` gives the checkpoint publisher a bounded view of the retained records at its cutoff. It reuses the SQLite snapshot lookup, checks the retained floor and accumulates UTF-8 bytes across pages. The file codec separately validates the final envelope and ciphertext size. No pruning policy is activated here.
