# Authenticated Dev Gateway and Reader Ledger

[Issue #13](https://github.com/Iqra-platform/iqra-backend/issues/13). Implementer Codex. Branch `codex/dev-session-http`. Effort 8/10. Base `2436c90`.

## Plan and acceptance

1. Apply the approved Reader Ledger SQLite schema atomically. Add a versioned migration for the verified Google display name and picture required by the existing Account response. Scope the instance to the verified reader key. Persist the encrypted grant and record first-account outbox data in the sign-in transaction.
2. Connect sign-in, refresh, profile, and sign-out HTTP routes. Use the exact Dev web origin, secure host-only cookies, allowlisted CORS and CSRF checks. Android may supply its refresh token in JSON, with sign-in disabled until its callback is configured. Keep the deployment feature off until credentials and a protected test route are approved.
3. Verify SQLite persistence, reader isolation, refresh retries, revocation across requests, response redaction, and health behavior against local workerd with synthetic Google credentials. Run PR CI and merge if green.
4. Deployment and secrets are a separate approved stage. Dev sign-in acceptance additionally needs an authenticated browser test through Cloudflare Access, including the preflight behavior and Google returning an offline grant. Queue delivery, reading changes and usage ingestion are out of this auth slice.

## Dev rollout

The workerd SQLite authorizer rejects `PRAGMA user_version`. This adapter maintains the schema version in a single-row `schema_version` table inside the same transaction as the DDL. Schema v2 adds the optional Google display name and picture, which are already part of the public Account response.

The checkout defaults to Auth disabled. For the protected Dev host, prepare the existing web app origin, the Dev JWT issuer/audience, the public-key JSON map keyed by `v1` (SPKI PEM values) and the Dev Google client ID. Bind the following Dev-only secrets from the approved secret store. Routing and grant keys are separate random 32-byte base64url values. The JWT key uses an Ed25519 PKCS#8 PEM.

- `GOOGLE_CLIENT_SECRET`
- `ROUTING_SECRET`
- `TOKEN_KEY_v1`
- `JWT_ED25519_v1`

Apply the SQLite Durable Object migration only after approval. Before enabling auth, configure Cloudflare Access to answer CORS preflight for the exact Dev origin while protecting real requests. Verify this from the Dev app with a prior Access login and credentialed requests. Use the Dev application's Google GIS code-model integration with `openid email` and the approved Drive scopes. Verify that the authorizing app returns a code and Google issues an offline grant. Enable auth only on the protected Dev worker. On rollback, disable auth or remove the Dev route while preserving the ledger namespace and data. Full browser verification requires the client-side GIS code flow and its exact headers.

## Verification

Gateway lint and type checks, the architectural layer check, and 46 Gateway tests passed locally. The integration suite uses real workerd SQLite and synthetic signed Google ID tokens. It verifies that encrypted grants and SHA-256 session digests survive eviction, concurrent refresh calls return the same pair, cross-install replay persists revocation, logout clears the browser cookie, readers remain isolated and a failed outbox write rolls back the first sign-in. Wrangler Dev dry run succeeded with the Reader Ledger binding and auth disabled.
