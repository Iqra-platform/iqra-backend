# E1.4 Revoke a device session

[Issue #18](https://github.com/Iqra-platform/iqra-backend/issues/18). Implementer Codex. Branch `codex/e1-4-revoke-device`. Requirements and acceptance approved by the owner.

`DELETE /v1/me/devices/{sid}` checks the calling Iqra JWT, install ID and the existing web origin and CSRF rules. The Reader Ledger authorizes the caller in their account namespace and revokes the selected session row. The Google grant and other sessions are preserved. Repeating a request for a known revoked session succeeds while the caller remains authorized. An unknown or foreign SID returns `404 not_found`. Self-revocation expires the browser refresh cookie.

Verify two installs under one account, an unrelated account, the original and refreshed credentials of the revoked device, a repeated request, and browser self-revocation. Verify the Worker preflight and CSRF checks with synthetic credentials. A protected Dev rollout will also need Cloudflare Access to allow the DELETE preflight for the existing Dev origin.
