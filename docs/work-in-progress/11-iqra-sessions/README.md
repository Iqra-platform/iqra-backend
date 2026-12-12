# E1.2 Iqra session credentials

[Issue #11](https://github.com/Iqra-platform/iqra-backend/issues/11). Implementer Codex. Branch `codex/e1-2-sessions`. Effort 6/10 for E1.2. Base commit `40ba36f`.

The [sign-in design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/accounts/sign-in-and-sessions.md) defines the credential format, rotation, device binding and revocation. The [E1.2 plan](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E1-auth.md#e12-iqra-sessions-jwt-refresh-rotation-device-limit) defines the ten-second retry for the same install.

## Plan and acceptance

1. Sign Iqra access JWTs with Ed25519 and verify audience, issuer, key ID, type, bounded lifetime and the expected device install. Exercise old verification keys during rotation and reject expired or incorrectly signed tokens.
2. Generate opaque refresh credentials containing 32 random bytes. Validate the routing prefix and store a SHA-256 digest of the whole token. No external services are involved.
3. Model a ten-second same-install refresh retry using the existing in-memory ledger. Verify race and replay behavior without assuming the memory model provides production transaction guarantees.
4. Run Gateway and contract checks locally and in PR CI. Public route wiring, persistent device rows, restart behavior, audit events and live Dev verification remain follow-up work.

## Status

The initial slice passes lint, type checking, the architecture check and 40 Gateway tests. Token tests exercise Ed25519 signatures in workerd, key rotation, expiry and credential binding. The ledger contract covers duplicate refreshes inside the ten-second window, replay from a different install, the device limit and idle expiry. The in-memory ledger still uses synthetic credential hashes. Production persistence, revocation audit events, HTTP and the authenticated Dev flow are pending.
