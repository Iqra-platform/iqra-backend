# E3 Reading Ledger POC runtime

Issue [#46](https://github.com/Iqra-platform/iqra-backend/issues/46) · Codex · `codex/reading-ledger-poc-runtime` · Effort 5/10 for this slice

This draft combines the journal in [#35](https://github.com/Iqra-platform/iqra-backend/pull/35) and the checkpoint scheduler in [#39](https://github.com/Iqra-platform/iqra-backend/pull/39). Review the runtime commit after the dependency commit. Rebase the runtime once those foundations land.

## Flow

1. The internal Reader Ledger append checks the device session, account state and sync switch. A single synthetic reader key and a versioned content secret gate the POC. The account UUID scopes derived keys and checkpoint generation.
2. The Ledger encrypts record bodies and updates the revision and checkpoint job in one SQLite transaction. The journal applies configured limits to batch size, bytes and append rate. The runtime allows one minute of timestamp skew.
3. The shared Durable Object Alarm opens a snapshot at the pinned revision and uses the configured checkpoint delay, retry bounds and file-size cap. Before each Drive attempt the Ledger checks access and reserves Drive quota for the reader. A retried or failed network attempt can count toward the quota if the request reached Drive.
4. The checkpoint publisher uploads one encrypted file to the user's Drive app data. After Drive acknowledges the file, the Ledger updates its local checkpoint marker. Reader records and the checkpoint use separate key derivations.
5. The protected POC exposes `GET /v1/sync/bootstrap` , `GET /v1/sync/changes`, and `POST /v1/sync/changes`. The normal Gateway bearer-token path and the Ledger both validate the device. Cursors use separate reader- and generation-scoped encryption. A paged pull pins its upper revision. A snapshot continuation expires after 15 minutes. Each response returns the current head, whether the caller's applied cursor is behind, and a digest of the effective global config.

## Verification

- Local Workers runtime and SQLite cover default-off behavior, foreign and revoked sessions, ciphertext isolation, atomic rollback and replay after eviction.
- A fixture invokes the same Alarm dispatcher and checks the mock OAuth refresh, Drive discovery and resumable upload, the quota charges and the uploaded checkpoint contents. Separate checkpoint tests cover a write after the pinned revision.

The HTTP integration test uses two independent fixture installations. It covers browser preflight, authenticated appends and duplicate retry, bootstrap, ordered pagination with a concurrent writer, a tampered cursor, the installed-device boundary and revocation.

The combined Gateway rollout, reader-app integration, shared Drive Governor, provider credentials, protected Dev validation and adoption of older reader data remain pending. This slice uses fixture accounts and a mocked Drive transport.
