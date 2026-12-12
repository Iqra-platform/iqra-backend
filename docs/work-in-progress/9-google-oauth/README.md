# E1.1 Google authorization code exchange

[Issue #9](https://github.com/Iqra-platform/iqra-backend/issues/9). Implementer Codex. Branch `codex/e1-1-google-oauth`. Effort 6/10 for E1.1. Based on `27f0dd4`.

The owner approved the Dev web Google Identity Services Popup flow without PKCE. See [E1.1](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E1-auth.md#e11-google-code-exchange-and-the-encrypted-grant) and the [M0 verification record](https://github.com/Iqra-platform/Iqra/issues/130).

## Plan and acceptance

1. Implement a Google OAuth adapter for code exchange, token refresh, revocation and ID token validation. Use fixed Google endpoints and provider keys. Validate issuer, audience, signature, expiry and verified profile claims. Keep provider bodies and credentials out of surfaced errors.
2. Implement the sign-in use case against the existing ledger and crypto ports. Enforce exact platform-specific redirect values before exchange. Derive a stable routing key from the verified Google subject. Hand the ledger only the encrypted refresh grant and never expose Google tokens in the sign-in result.
3. Exercise the adapter and sign-in use case with synthetic credentials and stubbed HTTP. Verify invalid identity never calls the ledger, retry without a returned refresh token delegates the consent decision to the ledger, and the existing health route still works.
4. Leave HTTP mounting, real persistence, Iqra JWTs, session cookies and live Dev verification to the corresponding integration steps. Do not bind live credentials for this slice.

## Verification

Run `npm run lint`, `npm run typecheck`, `npm test` and the PR checks. E1.1 end-to-end acceptance is pending a deployable authenticated session and ledger and an approved Dev deployment.

The client authorization request needs Google OpenID Connect identity scopes (`openid email`, plus `profile` for optional name and picture) alongside the initial Drive scopes. Calendar remains incremental. Confirm that the live Popup exchange returns a refresh token with the intended consent flow. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)

## Status

The first E1.1 slice passes the Gateway lint and type checks, 31 Gateway tests, the architectural layer check and all 13 contract tests. The suite verifies a signed synthetic Google identity, wrong issuer, audience, signature and expired tokens, exact redirect checks, AES-GCM round trip and wrong-key behavior, and returning-reader profile updates. The current deployed Dev Worker is still on the health-only build.
