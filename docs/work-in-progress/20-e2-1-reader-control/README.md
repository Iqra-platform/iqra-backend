# E2.1 Reader Ledger authorization and Control

[Issue #20](https://github.com/Iqra-platform/iqra-backend/issues/20). Implementer Codex. Branch `codex/e2-1-reader-control`. Owner approved local implementation and tests.

## Control

`PUT /internal/switches` uses the existing internal OpenAPI contract. It verifies `Iqra-Key-Id: v1`, a five-minute timestamp window and HMAC-SHA-256 against the raw body digest before applying a patch. The route is unavailable without the `CONTROL` binding and `CP_HMAC_KEY_v1` secret. The JSON must include a reason and use known switch keys and typed plan values within their contract bounds. A valid patch updates only the supplied keys. The control-plane audit trail belongs to its own implementation.

The SQLite-backed `Control` Durable Object uses one named instance, `global`. It stores a `settings` value containing global switches and limits per plan. `applied_control_update.id` identifies an accepted signed request by timestamp and body digest. `expires_at` ends its replay window. Storing both the update and the deduplication entry in the same transaction makes an exact retry safe after an intervening update.

The Reader Ledger caches a configuration snapshot for up to 60 seconds. A global kill switch takes priority, followed by the active reader override, the configured plan value and the code default. Existing `overrides` rows retain their expiry semantics. `/v1/me` returns effective limits. Sign-in and refresh use the effective session limits. Reader databases keep their current schema.

## Authorization and verification

The Ledger checks the reader namespace, account ID, install ID and live session before checking account restrictions and the applicable switch. Sign-in and profile remain available to a suspended user so the client can show their account state. Future costed commands must apply the authorization check inside the command before performing their operation.

Run the Gateway suite under workerd to verify signed updates, tampering, expiry, replay, cache timing, account state, limits and existing sessions. The FakeLedger still runs the full contract. Live-DO verification in this slice covers the implemented session and authorization paths. Usage reservations, sync commands and alarms need their corresponding later E2/E3 implementations before the remaining contract cases can run against SQLite.
