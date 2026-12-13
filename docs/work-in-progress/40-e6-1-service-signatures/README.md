# E6.1 Service signatures

Issue #40 · Codex · `codex/e6-1-service-signatures` · Effort 4/10 for E6.1

Implement the isolated signature primitive for the existing [Gateway and Control Plane contracts](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E6-control-plane.md#e61-service-skeleton-security-and-the-hmac-client).

- Match the Gateway's HMAC bytes and timestamp window using synthetic cross-runtime vectors. Reject missing keys, path or method changes, raw body changes, and expired signatures.
- Keep signing and verification local to this component; credential injection and request-body limits belong to the HTTP boundary. Replay-safe ingest uses event IDs. Mutating Gateway commands still need generation binding in [#31](https://github.com/Iqra-platform/iqra-backend/issues/31).
- Spring security chains, Cloudflare Access, Cloud Run and live integration remain deferred. No remote configuration or credentials changed.

The signer and verifier use the existing header syntax and exact method, path and body bytes. The test vector comes from independent Node HMAC code. The component uses Java 21's [HmacSHA256](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/javax/crypto/Mac.html) and [digest comparison](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/security/MessageDigest.html).
