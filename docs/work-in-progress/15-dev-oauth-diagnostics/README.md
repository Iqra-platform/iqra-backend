# Diagnose Google sign-in on Dev

[Issue #15](https://github.com/Iqra-platform/iqra-backend/issues/15). Implementer Codex. Branch `codex/dev-oauth-diagnostics`.

Complete the Google popup from the protected Dev sign-in page. The Gateway returns HTTP 502 and a subsequent refresh returns HTTP 401. The owner approved collecting diagnostics from one retry on Dev.

The Gateway can emit `iqra_google_sign_in_failed` when `AUTH_GOOGLE_DIAGNOSTICS=true`. The event contains the generated request ID, failure stage, an allowlisted reason, and upstream HTTP status when available. The sign-in API response stays generic. Only use the binding on `iqra-gateway-dev` behind Cloudflare Access. Enable custom Workers Logs there with invocation logs and traces disabled.

Verify the HTTP contract and exact log fields with the synthetic auth tests. Build the Dev bundle and stage it with the existing secrets and Reader Ledger. Verify the exact Access policy and anonymous redirect before asking the owner for one retry. Filter Workers Logs on the event name, diagnose the next action, and remove the Dev diagnostic binding after triage.

## Runtime fix

The owner's retry reached the Gateway, but its native fetch rejected `redirect: 'error'` at the pinned compatibility date before dispatching the token request. The adapter now uses manual redirect handling and rejects 3xx responses. The Gateway test constructs a native Workers request, checks that redirect following is disabled, and verifies handling of a successful token response and a 307.

Implementer Codex. Branch `codex/dev-oauth-redirect-fix`. Pending protected Dev rollout approval and real Google sign-in, refresh, and sign-out acceptance.
